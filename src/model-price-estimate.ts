/** Per-token base rates supplied by the control plane's model-price catalog. */
export interface ModelPriceRates {
  model: string;
  inputUsd: string;
  outputUsd: string;
  cacheReadUsd: string;
  cacheWriteUsd: string;
  /** Rates for a request whose input tokens are at or above `minPromptTokens`. */
  tier?: {
    minPromptTokens: number;
    inputUsd: string;
    outputUsd: string;
    cacheReadUsd: string;
    cacheWriteUsd: string;
  };
}

/** Why a call has no estimate; null when it does. */
export type CallCostEstimateReason = "no-price" | "no-tokens" | "tier-unknown";

export interface CallCostEstimate {
  costUsd: number | null;
  reason: CallCostEstimateReason | null;
}

/** The call fields the estimate reads. `requestUsage` is validated here, not trusted. */
export interface EstimateCallInput {
  model: string;
  tokensIn: number | null;
  tokensOut: number | null;
  cacheReadTokens?: number | null;
  cacheCreationTokens?: number | null;
  /** `usage_json.requestUsage`: rows of [inputTokens, cachedInputTokens, cacheWriteInputTokens, outputTokens]. */
  requestUsage?: unknown;
}

type RequestUsageRow = readonly [number, number, number, number];

interface Rates {
  inputUsd: string;
  outputUsd: string;
  cacheReadUsd: string;
  cacheWriteUsd: string;
}

function nonNegativeSafeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

/** The request rows of a call, or null when absent or of a wrong shape. */
function requestRows(value: unknown): RequestUsageRow[] | null {
  if (!Array.isArray(value)) return null;
  const rows: RequestUsageRow[] = [];
  for (const row of value) {
    if (!Array.isArray(row) || row.length !== 4 || !row.every(nonNegativeSafeInt)) return null;
    rows.push([row[0], row[1], row[2], row[3]]);
  }
  return rows;
}

/** A tier is usable only when its minimum can apply to at least one token. */
function usableTier(tier: ModelPriceRates["tier"]): tier is NonNullable<ModelPriceRates["tier"]> {
  return tier != null && Number.isSafeInteger(tier.minPromptTokens) && tier.minPromptTokens >= 1;
}

/** Smallest common scale so every rate can be summed exactly as an integer. */
function rateScale(rates: readonly string[]): number {
  return Math.max(...rates.map(rate => (rate.split(".")[1] ?? "").length));
}

function scaledRate(rate: string, scale: number): bigint {
  const [whole, fraction = ""] = rate.split(".");
  return BigInt(whole + fraction.padEnd(scale, "0"));
}

/** Parse the exact decimal once, avoiding rounding a numerator before division. */
function fromScaledTotal(total: bigint, scale: number): number {
  const digits = total.toString().padStart(scale + 1, "0");
  return Number(scale ? `${digits.slice(0, -scale)}.${digits.slice(-scale)}` : digits);
}

function uncachedInput(input: number | bigint, cached: number | bigint, written: number | bigint): bigint {
  const value = BigInt(input) - BigInt(cached) - BigInt(written);
  return value > 0n ? value : 0n;
}

/** Base rates on the call's token sums, used when no per-request tier applies. */
function fromTokenSums(call: EstimateCallInput, rates: Rates): number {
  const read = call.cacheReadTokens ?? 0;
  const write = call.cacheCreationTokens ?? 0;
  const values = [rates.inputUsd, rates.cacheReadUsd, rates.cacheWriteUsd, rates.outputUsd];
  const scale = rateScale(values);
  const counts = [uncachedInput(call.tokensIn!, read, write), BigInt(read), BigInt(write), BigInt(call.tokensOut!)];
  const total = values.reduce((sum, rate, i) => sum + scaledRate(rate, scale) * counts[i]!, 0n);
  return fromScaledTotal(total, scale);
}

/**
 * Sum one cost per request. A request at or above the tier minimum pays the tier rates
 * for all of its tokens; every other request pays the base rates.
 */
function fromRequests(rows: readonly RequestUsageRow[], price: ModelPriceRates, tier: NonNullable<ModelPriceRates["tier"]>): number {
  const base = [price.inputUsd, price.cacheReadUsd, price.cacheWriteUsd, price.outputUsd];
  const top = [tier.inputUsd, tier.cacheReadUsd, tier.cacheWriteUsd, tier.outputUsd];
  const scale = rateScale([...base, ...top]);
  const baseRates = base.map(rate => scaledRate(rate, scale));
  const tierRates = top.map(rate => scaledRate(rate, scale));
  let total = 0n;
  for (const [input, cached, written, output] of rows) {
    const rates = input >= tier.minPromptTokens ? tierRates : baseRates;
    const uncached = uncachedInput(input, cached, written);
    total += rates[0]! * uncached + rates[1]! * BigInt(cached) + rates[2]! * BigInt(written) + rates[3]! * BigInt(output);
  }
  return fromScaledTotal(total, scale);
}

/**
 * Estimate a call at the price list's rates. Returns the cost and, when there is none,
 * why: no price row for the model, no token totals, or a token total that may reach a
 * tier whose per-request usage was not recorded.
 */
export function estimateCallCost(call: EstimateCallInput, prices: readonly ModelPriceRates[]): CallCostEstimate {
  const price = prices.find(p => p.model === call.model);
  if (!price) return { costUsd: null, reason: "no-price" };
  if (call.tokensIn === null || call.tokensOut === null) return { costUsd: null, reason: "no-tokens" };
  const tier = usableTier(price.tier) ? price.tier : null;
  if (tier) {
    const rows = requestRows(call.requestUsage);
    // An empty list on a call with token sums is absent, not a measured zero: the call
    // spent tokens that no stored request accounts for.
    if (rows && (rows.length > 0 || (call.tokensIn === 0 && call.tokensOut === 0))) {
      return { costUsd: fromRequests(rows, price, tier), reason: null };
    }
    // Without request rows, a sum below the minimum cannot have reached the tier.
    if (call.tokensIn >= tier.minPromptTokens) return { costUsd: null, reason: "tier-unknown" };
  }
  return { costUsd: fromTokenSums(call, price), reason: null };
}

/** Estimate at per-token rates, preserving decimal precision until the result. */
export function estimateCallCostUsd(
  call: EstimateCallInput,
  prices: readonly ModelPriceRates[],
): number | null {
  return estimateCallCost(call, prices).costUsd;
}
