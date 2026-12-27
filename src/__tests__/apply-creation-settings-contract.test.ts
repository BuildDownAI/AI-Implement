// CON consumes these exchanges. Regenerate with UPDATE_CONTRACT_FIXTURES=1.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ApplyCreationSettingsArgsSchema } from "../restate/tools.js";
import { testDb } from "./helpers/test-db.js";
import { checkExchange, recordExchange, type Exchange } from "./contract-recorder.js";

const SECRET = "contract-test-runner-token-secret";
const CREDENTIAL = "contract-test-oauth-token";
const OPENROUTER_CREDENTIAL = "contract-test-openrouter-key";

beforeEach(async () => {
  // A fresh database per test; the recorder imports the handlers after this reset.
  await testDb();
});
afterEach(() => vi.unstubAllEnvs());

function stubEnvCredential(): void {
  vi.stubEnv("RUNNER_TOKEN_SECRET", SECRET);
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", CREDENTIAL);
}

/** Run the recorder and require the success envelope with one result per sent name. */
function expectResults(recorded: Exchange, expected: Record<string, unknown>): void {
  expect(recorded.response.status).toBe(200);
  expect(recorded.response.body.isError).toBeFalsy();
  const body = JSON.parse(recorded.response.body.content[0].text) as {
    results: Record<string, { status: string; reason?: string }>;
  };
  expect(body).toEqual({ results: expected });
  for (const [name, result] of Object.entries(body.results)) {
    expect(["applied", "unchanged", "skipped", "unsupported"], name).toContain(result.status);
    if (result.reason !== undefined) expect(result.reason.length, name).toBeLessThanOrEqual(64);
  }
}

it("records the strict argument schema", () => {
  const dir = new URL("../../docs/contracts/apply_creation_settings/", import.meta.url);
  const file = new URL("args.schema.json", dir);
  const text = `${JSON.stringify(z.toJSONSchema(ApplyCreationSettingsArgsSchema), null, 2)}\n`;
  if (process.env.UPDATE_CONTRACT_FIXTURES === "1") {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, text);
  }
  expect(readFileSync(file, "utf8")).toBe(text);
});

it("records applied then unchanged through the real route", async () => {
  stubEnvCredential();
  const args = { settings: { stageDefaults: "configured" } };
  const applied = await recordExchange("apply_creation_settings", { args }, { scope: "orchestrator:projects" });
  expectResults(applied, { stageDefaults: { status: "applied" } });
  checkExchange("apply_creation_settings", "applied", applied);

  const unchanged = await recordExchange("apply_creation_settings", { args }, { scope: "orchestrator:projects" });
  expectResults(unchanged, { stageDefaults: { status: "unchanged" } });
  checkExchange("apply_creation_settings", "unchanged", unchanged);
});

it("records a missing environment credential as skipped no_credential", async () => {
  vi.stubEnv("RUNNER_TOKEN_SECRET", SECRET);
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  const recorded = await recordExchange("apply_creation_settings", {
    args: { settings: { stageDefaults: "configured" } },
  }, { scope: "orchestrator:projects" });
  expectResults(recorded, { stageDefaults: { status: "skipped", reason: "no_credential" } });
  checkExchange("apply_creation_settings", "no-credential", recorded);
});

it("records an unknown name as unsupported without failing the known one", async () => {
  stubEnvCredential();
  const recorded = await recordExchange("apply_creation_settings", {
    args: { settings: { stageDefaults: "configured", futureThing: "x" } },
  }, { scope: "orchestrator:projects" });
  expectResults(recorded, {
    stageDefaults: { status: "applied" },
    futureThing: { status: "unsupported", reason: "unknown_setting" },
  });
  checkExchange("apply_creation_settings", "unknown-setting", recorded);
});

it("reports a semantically bad value as unsupported without failing the call", async () => {
  stubEnvCredential();
  const recorded = await recordExchange("apply_creation_settings", {
    args: { settings: { stageDefaults: "enabled" } },
  }, { scope: "orchestrator:projects" });
  expectResults(recorded, { stageDefaults: { status: "unsupported", reason: "invalid_value" } });
});

it("records the producer's refusal for a 65-character value", async () => {
  const recorded = await recordExchange("apply_creation_settings", {
    args: { settings: { stageDefaults: "x".repeat(65) } },
  }, { scope: "orchestrator:projects" });
  expect(recorded.response.status).toBe(200);
  expect(recorded.response.body.isError).toBe(true);
  expect(recorded.response.body.content[0].text).toMatch(/^400 /);
  checkExchange("apply_creation_settings", "invalid-args", recorded);
});

it("records a token without the projects grant as forbidden", async () => {
  const recorded = await recordExchange("apply_creation_settings", {
    args: { settings: { stageDefaults: "configured" } },
  }, { scope: "orchestrator:read" });
  expect(recorded.response.status).toBe(200);
  expect(recorded.response.body).toEqual({
    isError: true,
    content: [{ type: "text", text: "forbidden: apply_creation_settings requires the admin role" }],
  });
  checkExchange("apply_creation_settings", "read-scope-refused", recorded);
});

describe("argument schema boundaries", () => {
  const parse = (settings: Record<string, unknown>) => ApplyCreationSettingsArgsSchema.safeParse({ settings });
  const names = (count: number) => Object.fromEntries(
    Array.from({ length: count }, (_, index) => [`setting${index}`, "configured"]),
  );

  it("accepts 1 name, 32 names, and a 64-character value", () => {
    expect(parse({ stageDefaults: "configured" }).success).toBe(true);
    expect(parse(names(1)).success).toBe(true);
    expect(parse(names(32)).success).toBe(true);
    expect(parse({ stageDefaults: "x".repeat(64) }).success).toBe(true);
  });

  it("rejects an empty map, 33 names, a bad name, and a non-string value", () => {
    expect(parse({}).success).toBe(false);
    expect(parse(names(33)).success).toBe(false);
    expect(parse({ "1st": "configured" }).success).toBe(false);
    expect(parse({ "a-b": "configured" }).success).toBe(false);
    expect(parse({ [ "a".repeat(65) ]: "configured" }).success).toBe(false);
    expect(parse({ stageDefaults: 1 }).success).toBe(false);
  });

  it("rejects a 0-character and a 65-character value", () => {
    expect(parse({ stageDefaults: "" }).success).toBe(false);
    expect(parse({ stageDefaults: "x".repeat(65) }).success).toBe(false);
  });

  it("rejects an argument outside settings", () => {
    expect(ApplyCreationSettingsArgsSchema.safeParse({ settings: { stageDefaults: "configured" }, extra: true }).success).toBe(false);
  });
});
it("records repo prompt files alongside stage defaults through the real route", async () => {
  stubEnvCredential();
  const recorded = await recordExchange("apply_creation_settings", {
    args: { settings: { stageDefaults: "configured", repoPromptFiles: "ignore" } },
  }, { scope: "orchestrator:projects" });
  expectResults(recorded, {
    stageDefaults: { status: "applied" },
    repoPromptFiles: { status: "applied" },
  });
  checkExchange("apply_creation_settings", "repo-prompt-files", recorded);
});

// The control plane sends every setting in one call and replays by exact request match, so keep this order.
const ALL_SETTINGS = { settings: { stageDefaults: "configured", repoPromptFiles: "ignore", openRouterAccount: "adopt" } };

function stubOpenRouterEnv(openRouterKey: string): void {
  vi.stubEnv("RUNNER_TOKEN_SECRET", SECRET);
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  vi.stubEnv("OPENROUTER_API_KEY", openRouterKey);
}

it("records the OpenRouter adoption as applied then unchanged", async () => {
  stubOpenRouterEnv(OPENROUTER_CREDENTIAL);
  const applied = await recordExchange("apply_creation_settings", { args: ALL_SETTINGS }, { scope: "orchestrator:projects" });
  expectResults(applied, {
    stageDefaults: { status: "skipped", reason: "no_credential" },
    repoPromptFiles: { status: "applied" },
    openRouterAccount: { status: "applied" },
  });
  expect(JSON.stringify(applied)).not.toContain(OPENROUTER_CREDENTIAL);
  checkExchange("apply_creation_settings", "openrouter-applied", applied);

  const unchanged = await recordExchange("apply_creation_settings", { args: ALL_SETTINGS }, { scope: "orchestrator:projects" });
  expectResults(unchanged, {
    stageDefaults: { status: "skipped", reason: "no_credential" },
    repoPromptFiles: { status: "unchanged" },
    openRouterAccount: { status: "unchanged" },
  });
  expect(JSON.stringify(unchanged)).not.toContain(OPENROUTER_CREDENTIAL);
  checkExchange("apply_creation_settings", "openrouter-unchanged", unchanged);
});

it("records a missing OpenRouter key as skipped no_credential", async () => {
  stubOpenRouterEnv("");
  const recorded = await recordExchange("apply_creation_settings", { args: ALL_SETTINGS }, { scope: "orchestrator:projects" });
  expectResults(recorded, {
    stageDefaults: { status: "skipped", reason: "no_credential" },
    repoPromptFiles: { status: "applied" },
    openRouterAccount: { status: "skipped", reason: "no_credential" },
  });
  checkExchange("apply_creation_settings", "openrouter-no-credential", recorded);
});
