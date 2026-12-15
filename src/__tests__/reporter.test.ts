import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { HttpStepReporter, TokenStepReporter, RestateStepReporter } from "../pipeline/reporter.js";
import type { Step } from "../pipeline/types.js";
import { fakeFetch, type Reply } from "./helpers/fake-fetch.js";

const STEP: Step = {
  id: "implement.1",
  type: "implement",
  status: "running",
  started_at: "2026-05-19T00:00:00.000Z",
  ended_at: null,
  parent_step_id: "feedback-loop",
  inputs: {},
  outputs: {},
  logs_url: null,
};

const networkError: Reply = () => {
  throw new TypeError("fetch failed");
};

describe("HttpStepReporter", () => {
  it("retries transient fetch failures before reporting a step", async () => {
    const orchestrator = fakeFetch({ "POST /api/step-report": [networkError, { status: 200 }] });
    const reporter = new HttpStepReporter("http://orchestrator.test", "nonce", {
      fetchImpl: orchestrator.fetch,
      retryDelaysMs: [0],
    });

    await reporter.report(STEP);

    expect(orchestrator.calls).toHaveLength(2);
  });

  it("retries retryable HTTP responses", async () => {
    const orchestrator = fakeFetch({ "POST /api/step-report": [{ status: 503 }, { status: 200 }] });
    const reporter = new HttpStepReporter("http://orchestrator.test", "nonce", {
      fetchImpl: orchestrator.fetch,
      retryDelaysMs: [0],
    });

    await reporter.report(STEP);

    expect(orchestrator.calls).toHaveLength(2);
  });

  it("does not retry non-retryable HTTP responses", async () => {
    const orchestrator = fakeFetch({ "POST /api/step-report": [{ status: 403 }] });
    const reporter = new HttpStepReporter("http://orchestrator.test", "nonce", {
      fetchImpl: orchestrator.fetch,
      retryDelaysMs: [0, 0],
    });

    await reporter.report(STEP);

    expect(orchestrator.calls).toHaveLength(1);
  });
});

describe("TokenStepReporter", () => {
  beforeEach(() => {
    delete process.env.GITHUB_RUN_ID;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("posts step reports with a bearer progress token", async () => {
    const orchestrator = fakeFetch({ "POST /runner/progress": { status: 200 } });
    const reporter = new TokenStepReporter("https://orchestrator.example", "progress-token", {
      fetchImpl: orchestrator.fetch,
      retryDelaysMs: [],
    });

    await reporter.report(STEP);

    expect(orchestrator.calls).toHaveLength(1);
    expect(orchestrator.calls[0].url.href).toBe("https://orchestrator.example/runner/progress");
    expect(Object.fromEntries(orchestrator.calls[0].headers)).toEqual({
      "content-type": "application/json",
      authorization: "Bearer progress-token",
    });
    expect(JSON.parse(orchestrator.calls[0].body)).toEqual({ step: STEP });
  });

  it("includes the GitHub run ID when the workflow provides one", async () => {
    vi.stubEnv("GITHUB_RUN_ID", "32595525188");
    const orchestrator = fakeFetch({ "POST /runner/progress": { status: 200 } });
    const reporter = new TokenStepReporter("https://orchestrator.example", "progress-token", {
      fetchImpl: orchestrator.fetch,
      retryDelaysMs: [],
    });

    await reporter.report(STEP);

    expect(JSON.parse(orchestrator.calls[0].body)).toEqual({
      step: STEP,
      githubRunId: 32595525188,
    });
  });

  it("posts no githubToken or machineNonce in inputs or outputs", async () => {
    const orchestrator = fakeFetch({ "POST /runner/progress": { status: 200 } });
    const reporter = new TokenStepReporter("https://orchestrator.example", "progress-token", {
      fetchImpl: orchestrator.fetch,
      retryDelaysMs: [],
    });

    await reporter.report({
      ...STEP,
      inputs: { githubToken: "ghs_secret", machineNonce: "nonce-secret", repoOwner: "org" },
      outputs: { githubToken: "ghs_secret", workspaceDir: "/w" },
    });

    const body = orchestrator.calls[0].body;
    expect(body).not.toContain("ghs_secret");
    expect(body).not.toContain("nonce-secret");
    expect(JSON.parse(body).step.inputs).toEqual({ repoOwner: "org" });
    expect(JSON.parse(body).step.outputs).toEqual({ workspaceDir: "/w" });
  });

  it("never throws when every attempt fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const orchestrator = fakeFetch({
      "POST /runner/progress": () => {
        throw new Error("network down");
      },
    });
    const reporter = new TokenStepReporter("https://orchestrator.example", "progress-token", {
      fetchImpl: orchestrator.fetch,
      retryDelaysMs: [0],
    });

    await expect(reporter.report(STEP)).resolves.toBeUndefined();
    expect(orchestrator.calls).toHaveLength(2);
  });
});

describe("RestateStepReporter", () => {
  it("queues exactly one redacted event per report without mutating the step", async () => {
    const push = vi.fn();
    const reporter = new RestateStepReporter(push);
    const step = { ...STEP, inputs: { githubToken: "secret", value: "kept" } };
    await reporter.report(step);
    await reporter.report({ ...STEP, status: "passed" });
    expect(push).toHaveBeenCalledTimes(2);
    expect(push.mock.calls[0][0]).toEqual({ kind: "step", step: { ...step, inputs: { value: "kept" } } });
    expect(push.mock.calls[1][0]).toEqual({ kind: "step", step: { ...STEP, status: "passed" } });
    expect(step.inputs.githubToken).toBe("secret");
  });
});


it.each(["token", "restate"])("%s reporter removes credentials and limits outputs without mutation", async kind => {
  const original = { ...STEP, inputs: { githubToken: "secret" },
    outputs: { machineNonce: "nonce", text: "x".repeat(64_001) } };
  const before = structuredClone(original);
  let sent: Step;
  if (kind === "token") {
    const orchestrator = fakeFetch({ "POST /runner/progress": { status: 200 } });
    await new TokenStepReporter("https://orchestrator.example", "token", {
      fetchImpl: orchestrator.fetch, retryDelaysMs: [],
    }).report(original);
    sent = JSON.parse(orchestrator.calls[0].body).step;
  } else {
    const push = vi.fn();
    await new RestateStepReporter(push).report(original);
    sent = push.mock.calls[0][0].step;
  }
  expect(sent).toEqual({ ...STEP, outputs: { text: "[truncated: 101 characters removed]\n" + "x".repeat(63_900) } });
  expect(original).toEqual(before);
});
