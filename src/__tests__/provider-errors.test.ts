import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  parseLine,
  extractErrorMessage,
  extractProviderError,
  type StreamEvent,
} from "../pipeline/claude-stream.js";
import { CodexStreamParser } from "../pipeline/codex-stream.js";
import { classifyLlmResult } from "../pipeline/failure-classification.js";
import type { LLMResult } from "../pipeline/types.js";
import { pinnedRunnerVersion } from "./helpers/pinned-runner-version.js";

/**
 * The recorded provider answers of the pinned Claude Code and Codex versions (the ARGs in
 * Dockerfile.session), read through each tool's real parser. Every recording ended with exit
 * code 1 (the Claude and Codex exec processes, and the adapter's failure).
 */
const FIXTURES = new URL("./fixtures/provider-errors/", import.meta.url);
const CLAUDE_VERSION = pinnedRunnerVersion("CLAUDE_CODE_VERSION");
const CODEX_VERSION = pinnedRunnerVersion("CODEX_CLI_VERSION");
const CLAUDE_FOLDER = `claude-${CLAUDE_VERSION}`;
const CODEX_EXEC_FOLDER = `codex-exec-${CODEX_VERSION}`;
const CTX = { stage: "implement", attempt: 1, expectsStructuredOutput: false };

function fixtureLines(folder: string, file: string): string[] {
  return readFileSync(new URL(`${folder}/${file}.jsonl`, FIXTURES), "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function claudeResult(folder: string, file: string): LLMResult {
  const events = fixtureLines(folder, file)
    .map((line) => parseLine(line))
    .filter((event): event is StreamEvent => event !== null);
  return {
    stdout: "",
    stderr: "",
    exitCode: 1,
    tokensUsed: 0,
    errorMessage: extractErrorMessage(events),
    providerError: extractProviderError(events),
  };
}

function codexExecResult(folder: string, file: string): LLMResult {
  const parser = new CodexStreamParser();
  parser.push(readFileSync(new URL(`${folder}/${file}.jsonl`, FIXTURES), "utf8"));
  parser.end();
  return parser.toResult({ exitCode: 1 });
}

const CLAUDE_CASES: Array<[file: string, code: string]> = [
  ["session_limit", "ACCOUNT_USAGE_LIMIT"],
  ["weekly_limit", "ACCOUNT_USAGE_LIMIT"],
  ["opus_limit", "ACCOUNT_USAGE_LIMIT"],
  ["out_of_credits", "ACCOUNT_USAGE_LIMIT"],
  ["credit_low", "ACCOUNT_USAGE_LIMIT"],
  ["token_expired", "PROVIDER_AUTH"],
  ["token_revoked", "PROVIDER_AUTH"],
  ["org_disabled", "PROVIDER_AUTH"],
  ["model_404", "PROVIDER_CONFIG"],
  ["rate_429", "PROVIDER_RATE_LIMITED"],
  ["server_limiting", "PROVIDER_RATE_LIMITED"],
];

const CODEX_EXEC_CASES: Array<[file: string, code: string]> = [
  ["api_usage_limit", "ACCOUNT_USAGE_LIMIT"],
  ["api_quota", "ACCOUNT_USAGE_LIMIT"],
  ["api_401", "PROVIDER_AUTH"],
  ["api_404", "PROVIDER_CONFIG"],
  ["api_rate", "PROVIDER_RATE_LIMITED"],
];

describe(`Claude Code ${CLAUDE_VERSION} recorded provider answers`, () => {
  it.each(CLAUDE_CASES)("%s.jsonl gives %s", (file, code) => {
    const record = classifyLlmResult(claudeResult(CLAUDE_FOLDER, file), CTX);
    expect(record.code).toBe(code);
  });

  it("reads the status but no limit from a short 429 that carries no api_error", () => {
    expect(extractProviderError(
      fixtureLines(CLAUDE_FOLDER, "rate_429").map((line) => parseLine(line)).filter((e): e is StreamEvent => e !== null),
    )).toEqual({ httpStatus: 429 });
  });

  it("reads no provider record from a result that is not an error", () => {
    expect(extractProviderError([
      { type: "result", subtype: "success", is_error: false, api_error_status: 404 },
    ])).toBeUndefined();
  });

  it("reads no provider record from a result that carries neither field", () => {
    expect(extractProviderError([
      { type: "result", subtype: "success", is_error: true, result: "boom" },
    ])).toBeUndefined();
  });
});

describe(`Codex exec ${CODEX_VERSION} recorded provider answers`, () => {
  it.each(CODEX_EXEC_CASES)("%s.jsonl gives %s", (file, code) => {
    const record = classifyLlmResult(codexExecResult(CODEX_EXEC_FOLDER, file), CTX);
    expect(record.code).toBe(code);
  });

  it("reads the status from the fixed unexpected-status form", () => {
    expect(codexExecResult(CODEX_EXEC_FOLDER, "api_404").providerError).toEqual({ httpStatus: 404 });
  });
});
