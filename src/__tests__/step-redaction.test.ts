import { describe, expect, it } from "vitest";
import { loadPipelineDefinition } from "../pipeline/pipeline-loader.js";
import { limitStepOutputs, redactStepCredentials } from "../pipeline/step-redaction.js";
import type { Step } from "../pipeline/types.js";
import { makeContext } from "./helpers/builders.js";

const TOKEN = "ghs_SENTINEL_TOKEN_VALUE";
const NONCE = "SENTINEL_NONCE_VALUE";

function step(inputs: Record<string, unknown>, outputs: Record<string, unknown>): Step {
  return {
    id: "clone",
    type: "clone",
    status: "passed",
    started_at: "2026-10-07T00:00:00.000Z",
    ended_at: "2026-10-07T00:00:01.000Z",
    parent_step_id: null,
    inputs,
    outputs,
    logs_url: null,
  };
}

describe("redactStepCredentials", () => {
  it("strips credentials from the clone step's real inputs and outputs shape", () => {
    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml");
    const cloneDef = pipeline.steps.find((s) => s.id === "clone")!;
    const context = makeContext({
      githubToken: TOKEN,
      nonce: NONCE,
      githubOwner: "org",
      githubRepo: "repo",
      branch: "main",
      workspaceDir: "/workspace",
    });
    const inputs = context.resolveInputs(cloneDef.inputs);
    expect(inputs.githubToken).toBe(TOKEN);
    expect(inputs.machineNonce).toBe(NONCE);

    const outputs = {
      workspaceDir: "/workspace",
      clonedRef: "abc123",
      cloneMethod: "shallow",
      repoOwner: "org",
      repoRepo: "repo",
      branch: "main",
      githubToken: TOKEN,
    };
    const result = redactStepCredentials(step({ ...inputs, ghToken: TOKEN, anythingSecret: "s" }, outputs));

    const json = JSON.stringify(result);
    expect(json).not.toContain(TOKEN);
    expect(json).not.toContain(NONCE);
    expect(result.outputs).toMatchObject({
      workspaceDir: "/workspace",
      repoOwner: "org",
      repoRepo: "repo",
      branch: "main",
      clonedRef: "abc123",
    });
    expect(result.inputs).not.toHaveProperty("machineNonce");
    expect(result.inputs).not.toHaveProperty("ghToken");
    expect(result.inputs).not.toHaveProperty("anythingSecret");
    expect(result.inputs).not.toHaveProperty("githubToken");
    expect(result.outputs).not.toHaveProperty("githubToken");
  });

  it("returns an equal step when there is no credential key, and does not mutate its input", () => {
    const plain = step({ a: 1, nested: { b: [1, 2] } }, { workspaceDir: "/w" });
    expect(redactStepCredentials(plain)).toEqual(plain);

    const secret = step({ githubToken: TOKEN }, { x: { deepSecret: "s", ok: true } });
    const copy = structuredClone(secret);
    const result = redactStepCredentials(secret);
    expect(secret).toEqual(copy);
    expect(result.outputs).toEqual({ x: { ok: true } });
  });

  it("tolerates a step whose inputs or outputs are missing", () => {
    const bare = { ...step({}, {}), inputs: undefined, outputs: undefined } as unknown as Step;
    expect(() => redactStepCredentials(bare)).not.toThrow();
  });
});


describe("limitStepOutputs", () => {
  it("keeps the exact ASCII tail and is idempotent without mutation", () => {
    const text = "a".repeat(2_936_100) + "z".repeat(63_900);
    const original = step({ text }, { text });
    const before = structuredClone(original);
    const limited = limitStepOutputs(original);
    expect(limited.outputs.text).toBe("[truncated: 2936100 characters removed]\n" + text.slice(-63_900));
    expect((limited.outputs.text as string).length).toBeLessThanOrEqual(64_000);
    expect(limitStepOutputs(limited)).toEqual(limited);
    expect(limited.inputs).toBe(original.inputs);
    expect(original).toEqual(before);
  });

  it("does not split a surrogate pair at the retained boundary", () => {
    const text = "x".repeat(2_936_099) + "😀" + "z".repeat(63_899);
    expect(text).toHaveLength(3_000_000);
    expect(limitStepOutputs(step({}, { text })).outputs.text)
      .toBe("[truncated: 2936101 characters removed]\n" + text.slice(-63_899));
  });

  it("limits nested output strings only above 64000 and preserves other leaves and inputs", () => {
    const short = "x".repeat(64_000);
    const long = short + "z";
    const date = new Date();
    const original = step({ text: long }, { short, nested: [{ text: long, values: [null, true, 42, date] }] });
    const before = structuredClone(original);
    expect(limitStepOutputs(original)).toEqual(step(original.inputs, {
      short, nested: [{ text: "[truncated: 101 characters removed]\n" + long.slice(-63_900), values: [null, true, 42, date] }],
    }));
    expect(original).toEqual(before);
  });

  it.each([undefined, null, "x".repeat(64_001), 42, true])("tolerates missing or non-object outputs", outputs => {
    const original = { ...step({}, {}), outputs } as unknown as Step;
    expect(limitStepOutputs(original)).toEqual(original);
    expect(redactStepCredentials(original)).toEqual(original);
  });

  it("combines credential removal with limiting without mutation", () => {
    const original = step({ githubToken: TOKEN }, { nested: [{ apiSecret: TOKEN, text: "x".repeat(64_001) }] });
    const before = structuredClone(original);
    expect(redactStepCredentials(original)).toEqual(step({}, {
      nested: [{ text: "[truncated: 101 characters removed]\n" + "x".repeat(63_900) }],
    }));
    expect(original).toEqual(before);
  });
});
