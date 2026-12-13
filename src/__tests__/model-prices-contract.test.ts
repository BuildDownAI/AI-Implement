import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { modelPricesResponseSchema } from "../restate/model-prices.js";

const root = new URL("./fixtures/contracts/model-prices/", import.meta.url);
const read = (name: string) => readFileSync(new URL(name, root));
const lock = JSON.parse(read("contracts.lock.json").toString()) as {
  repo: string; commit: string; files: Record<string, string>;
};
const producerSchema = z.fromJSONSchema(JSON.parse(read("response.schema.json").toString()));

describe("pinned Control-Plane model price contract", () => {
  it("locks all five producer files", () => {
    expect(lock.repo).toBe("BuildDownAI/Control-Plane");
    expect(lock.commit).toBe("f654dc7");
    expect(Object.keys(lock.files).sort()).toEqual([
      "empty.json", "response.schema.json", "several-models-tier.json", "several-models.json", "unavailable.json",
    ]);
    for (const [name, hash] of Object.entries(lock.files)) {
      expect(createHash("sha256").update(read(name)).digest("hex"), name).toBe(hash);
    }
  });

  for (const name of ["several-models.json", "several-models-tier.json", "empty.json", "unavailable.json"]) {
    const { response } = JSON.parse(read(name).toString());
    if (response.status !== 200) continue;
    it(`validates ${name} against producer and consumer schemas without changing values`, () => {
      expect(producerSchema.parse(response.body)).toEqual(response.body);
      expect(modelPricesResponseSchema.parse(response.body)).toEqual(response.body);
    });
  }

  it("rejects dates outside the producer timestamp pattern", () => {
    const { response } = JSON.parse(read("several-models.json").toString());
    response.body.prices[0].effectiveFrom = "not-a-timestamp";
    expect(producerSchema.safeParse(response.body).success).toBe(false);
    expect(modelPricesResponseSchema.safeParse(response.body).success).toBe(false);
  });

  describe("tier", () => {
    const tieredBody = () => JSON.parse(read("several-models-tier.json").toString()).response.body;
    const parses = (body: unknown) =>
      [producerSchema.safeParse(body).success, modelPricesResponseSchema.safeParse(body).success];

    it.each([1, 9007199254740991])("accepts the tier minimum boundary %d", (minPromptTokens) => {
      const body = tieredBody();
      body.prices[0].tier.minPromptTokens = minPromptTokens;
      expect(parses(body)).toEqual([true, true]);
    });

    it.each([0, -1, 1.5, 9007199254740992])("rejects the tier minimum %d", (minPromptTokens) => {
      const body = tieredBody();
      body.prices[0].tier.minPromptTokens = minPromptTokens;
      expect(parses(body)).toEqual([false, false]);
    });

    it.each(["minPromptTokens", "inputUsd", "outputUsd", "cacheReadUsd", "cacheWriteUsd"])(
      "rejects a tier missing %s", (key) => {
        const body = tieredBody();
        delete body.prices[0].tier[key];
        expect(parses(body)).toEqual([false, false]);
      },
    );

    it.each(["inputUsd", "outputUsd", "cacheReadUsd", "cacheWriteUsd"])(
      "rejects the tier rate %s outside the decimal pattern", (key) => {
        const body = tieredBody();
        body.prices[0].tier[key] = "not-a-rate";
        expect(parses(body)).toEqual([false, false]);
      },
    );

    it("rejects unknown keys at the response, price, and tier level", () => {
      const response = tieredBody();
      response.extra = true;
      const price = tieredBody();
      price.prices[0].extra = true;
      const tier = tieredBody();
      tier.prices[0].tier.extra = true;
      for (const body of [response, price, tier]) expect(parses(body)).toEqual([false, false]);
    });
  });
});
