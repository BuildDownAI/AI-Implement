import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { estimateCallCost, estimateCallCostUsd, type ModelPriceRates } from "../model-price-estimate.js";
import type { ModelPrice } from "../restate/model-prices.js";

const prices: ModelPrice[] = JSON.parse(readFileSync(new URL("./fixtures/contracts/model-prices/several-models.json", import.meta.url), "utf8")).response.body.prices;
const call = { model: "a-dated", tokensIn: 100, tokensOut: 10 };
describe("estimateCallCostUsd", () => {
  it.each([
    [call, 0.00031234567890123456789],
    [{ ...call, cacheReadTokens: 20, cacheCreationTokens: 30 }, 0.000281172839450617283945],
    [{ ...call, cacheReadTokens: 200, cacheCreationTokens: 30 }, 0.000175],
    [{ ...call, tokensIn: 0, tokensOut: 0 }, 0],
    [{ ...call, model: "unknown" }, null],
    [{ ...call, tokensIn: null }, null],
    [{ ...call, tokensOut: null }, null],
  ])("prices %j using recorded base rates", (input, expected) => {
    expect(estimateCallCostUsd(input, prices)).toBe(expected);
  });
  it("returns null without prices", () => expect(estimateCallCostUsd(call, [])).toBeNull());
});

describe("estimateCallCost", () => {
  const tiered: ModelPriceRates = {
    model: "tiered",
    inputUsd: "1",
    outputUsd: "2",
    cacheReadUsd: "0.5",
    cacheWriteUsd: "3",
    tier: { minPromptTokens: 100, inputUsd: "10", outputUsd: "20", cacheReadUsd: "5", cacheWriteUsd: "30" },
  };
  // One request at the tier and one below it: 75*10 + 20*5 + 5*30 + 10*20 + 99*1 + 1*2.
  const mixedRequests = { model: "tiered", tokensIn: 199, tokensOut: 11, requestUsage: [[100, 20, 5, 10], [99, 0, 0, 1]] };

  it.each([
    ["no price row", { model: "missing", tokensIn: 100, tokensOut: 10 }, [], null, "no-price"],
    ["no input tokens", { model: "tiered", tokensIn: null, tokensOut: 10 }, [tiered], null, "no-tokens"],
    ["no output tokens", { model: "tiered", tokensIn: 100, tokensOut: null }, [tiered], null, "no-tokens"],
    ["no tier", { model: "tiered", tokensIn: 100, tokensOut: 10 }, [{ ...tiered, tier: undefined }], 120, null],
    ["tier with request usage", mixedRequests, [tiered], 1301, null],
    ["tier, no request usage, below the minimum", { model: "tiered", tokensIn: 99, tokensOut: 10 }, [tiered], 119, null],
    ["tier, no request usage, at the minimum", { model: "tiered", tokensIn: 100, tokensOut: 10 }, [tiered], null, "tier-unknown"],
  ])("returns the estimate and reason for %s", (_name, input, priceList, costUsd, reason) => {
    expect(estimateCallCost(input, priceList)).toEqual({ costUsd, reason });
  });

  it("keeps base and tier rates of different scales exact across mixed requests", () => {
    const priceList: ModelPriceRates[] = [{
      model: "precise",
      inputUsd: "0.000002123456789012345678900",
      outputUsd: "0.0000100",
      cacheReadUsd: "0",
      cacheWriteUsd: "0.0000025",
      tier: {
        minPromptTokens: 100,
        inputUsd: "0.000002123456789012345678900",
        outputUsd: "0.0000100",
        cacheReadUsd: "0",
        cacheWriteUsd: "0.0000025",
      },
    }];
    expect(estimateCallCost({
      model: "precise", tokensIn: 100, tokensOut: 10, requestUsage: [[100, 0, 0, 10]],
    }, priceList)).toEqual({ costUsd: 0.00031234567890123456789, reason: null });
    // One tier request and one below the minimum, summed as one exact decimal.
    expect(estimateCallCost({
      model: "precise", tokensIn: 180, tokensOut: 20, requestUsage: [[100, 0, 0, 10], [80, 0, 0, 10]],
    }, priceList)).toEqual({ costUsd: 0.000582222222022222222202, reason: null });
  });

  it("treats an empty request list with token sums as absent at the tier minimum", () => {
    expect(estimateCallCost({ model: "tiered", tokensIn: 100, tokensOut: 10, requestUsage: [] }, [tiered]))
      .toEqual({ costUsd: null, reason: "tier-unknown" });
  });

  it("falls back to the token sums for an empty request list below the tier minimum", () => {
    const aboveMinimum: ModelPriceRates = { ...tiered, tier: { ...tiered.tier!, minPromptTokens: 101 } };
    expect(estimateCallCost({ model: "tiered", tokensIn: 100, tokensOut: 10, requestUsage: [] }, [aboveMinimum]))
      .toEqual({ costUsd: 120, reason: null });
  });

  it("prices output-only tokens at base rates for an empty request list", () => {
    expect(estimateCallCost({ model: "tiered", tokensIn: 0, tokensOut: 10, requestUsage: [] }, [tiered]))
      .toEqual({ costUsd: 20, reason: null });
  });

  it("keeps an empty request list a measured zero when both token sums are zero", () => {
    expect(estimateCallCost({ model: "tiered", tokensIn: 0, tokensOut: 0, requestUsage: [] }, [tiered]))
      .toEqual({ costUsd: 0, reason: null });
  });

  it("clamps uncached input at zero per request", () => {
    // Cached and cache-write tokens exceed the request's input, so uncached input is zero: 20*0.5 + 30*3 + 5*2.
    expect(estimateCallCost({ model: "tiered", tokensIn: 50, tokensOut: 5, requestUsage: [[10, 20, 30, 5]] }, [tiered]))
      .toEqual({ costUsd: 110, reason: null });
  });

  it.each([
    ["a non-array", "two"],
    ["a short row", [[100, 20, 5]]],
    ["a non-integer", [[100, 20, 5, 1.5]]],
    ["a negative value", [[100, -1, 0, 10]]],
  ])("treats %s request usage as absent", (_name, requestUsage) => {
    // Present request rows would pay the tier (1000 + ...); absent rows at the minimum are unknown.
    expect(estimateCallCost({ model: "tiered", tokensIn: 100, tokensOut: 10, requestUsage }, [tiered]))
      .toEqual({ costUsd: null, reason: "tier-unknown" });
    expect(estimateCallCost({ model: "tiered", tokensIn: 99, tokensOut: 10, requestUsage }, [tiered]))
      .toEqual({ costUsd: 119, reason: null });
  });

  it.each([0, -1, 1.5, Number.NaN])("treats a tier minimum of %s as no tier", (minPromptTokens) => {
    const priceList: ModelPriceRates[] = [{ ...tiered, tier: { ...tiered.tier!, minPromptTokens } }];
    expect(estimateCallCost({ model: "tiered", tokensIn: 1000, tokensOut: 10, requestUsage: [[1000, 0, 0, 10]] }, priceList))
      .toEqual({ costUsd: 1020, reason: null });
  });

  it("keeps the cost-only wrapper in step with the detailed estimate", () => {
    expect(estimateCallCostUsd(mixedRequests, [tiered])).toBe(estimateCallCost(mixedRequests, [tiered]).costUsd);
    expect(estimateCallCostUsd({ model: "tiered", tokensIn: 99, tokensOut: 10 }, [tiered])).toBe(119);
    expect(estimateCallCostUsd({ model: "missing", tokensIn: 1, tokensOut: 1 }, [tiered])).toBeNull();
  });
});
