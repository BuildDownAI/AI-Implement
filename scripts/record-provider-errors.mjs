// Records the provider answers that src/__tests__/fixtures/provider-errors/ holds, one folder
// per tool and version. Run it in the runner image of the pinned versions, so the tools, the
// versions and the files all agree. The image's default entrypoint is the session bootstrap,
// so node is selected explicitly:
//
//   docker run --rm --network none --entrypoint node \
//     -v "$PWD:/repo" -w /repo \
//     "${RUNNER_IMAGE:-ghcr.io/builddownai/ai-implement-runner:next}" \
//     scripts/record-provider-errors.mjs
//
// It needs no network and no real key: every run talks to a local HTTP server on 127.0.0.1
// with a false token. The version each tool reports (claude --version, codex --version)
// names the folder, so a recording of a new pinned version lands beside the old one.
//
// The list of cases is exported, and the recording only starts when this file is the main
// module, so a test can import the list and the pure checks without Docker or a child process.

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const FIXTURES_DIR = join(REPO_ROOT, "src/__tests__/fixtures/provider-errors");

const CLAUDE_MODEL = "claude-opus-5-5";
const CODEX_MODEL = "gpt-6.1-sol";
const PROMPT = "say hi";
const CLAUDE_TOKEN = "sk-ant-oat01-false-token-for-test";
const CODEX_KEY = "sk-fake-test";
const RUN_TIMEOUT_MS = 120_000;

const RATE_LIMIT_MESSAGE = "This request would exceed your account's rate limit. Please try again later.";

function resetAt() {
  return Math.floor(Date.now() / 1000) + 7200;
}

/** The Anthropic error envelope. */
function claudeBody(type, message) {
  return JSON.stringify({ type: "error", error: { type, message }, request_id: "req_1" });
}

/** The unified rate-limit headers of a Claude subscription response. */
function claudeHeaders(claim, overageReason = "org_level_disabled") {
  return {
    "anthropic-ratelimit-unified-status": "rejected",
    "anthropic-ratelimit-unified-reset": String(resetAt()),
    "anthropic-ratelimit-unified-representative-claim": claim,
    "anthropic-ratelimit-unified-overage-status": "rejected",
    "anthropic-ratelimit-unified-overage-disabled-reason": overageReason,
    "x-should-retry": "false",
  };
}

function codexError(type, code, message) {
  return JSON.stringify({ error: { type, code, message, param: null } });
}

/**
 * One case per recorded answer. `headers` and `body` are functions, so a reset time is
 * computed when the case runs rather than when the module is imported. `tool` names the
 * tool path; a `codex` case runs on both the exec and the app-server paths.
 */
export const CASES = [
  {
    name: "session_limit",
    tool: "claude",
    status: 429,
    headers: () => claudeHeaders("five_hour"),
    body: () => claudeBody("rate_limit_error", RATE_LIMIT_MESSAGE),
  },
  {
    name: "weekly_limit",
    tool: "claude",
    status: 429,
    headers: () => claudeHeaders("seven_day"),
    body: () => claudeBody("rate_limit_error", RATE_LIMIT_MESSAGE),
  },
  {
    name: "opus_limit",
    tool: "claude",
    status: 429,
    headers: () => claudeHeaders("seven_day_opus"),
    body: () => claudeBody("rate_limit_error", RATE_LIMIT_MESSAGE),
  },
  {
    name: "out_of_credits",
    tool: "claude",
    status: 429,
    headers: () => claudeHeaders("overage", "out_of_credits"),
    body: () => claudeBody("rate_limit_error", RATE_LIMIT_MESSAGE),
  },
  {
    name: "server_limiting",
    tool: "claude",
    status: 429,
    headers: () => ({
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-reset": String(resetAt()),
      "x-should-retry": "false",
    }),
    body: () => claudeBody("rate_limit_error", RATE_LIMIT_MESSAGE),
  },
  {
    name: "rate_429",
    tool: "claude",
    status: 429,
    headers: () => ({ "x-should-retry": "false" }),
    body: () => claudeBody("rate_limit_error", "Number of request tokens has exceeded your per-minute rate limit"),
  },
  {
    name: "credit_low",
    tool: "claude",
    status: 400,
    headers: () => ({}),
    body: () =>
      claudeBody(
        "invalid_request_error",
        "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
      ),
  },
  {
    name: "token_expired",
    tool: "claude",
    status: 401,
    headers: () => ({}),
    body: () =>
      claudeBody("authentication_error", "OAuth token has expired. Please obtain a new token or refresh your existing token."),
  },
  {
    name: "token_revoked",
    tool: "claude",
    status: 403,
    headers: () => ({}),
    body: () => claudeBody("permission_error", "OAuth token has been revoked. Please run /login"),
  },
  {
    name: "org_disabled",
    tool: "claude",
    status: 403,
    headers: () => ({}),
    body: () => claudeBody("permission_error", "OAuth authentication is currently not allowed for this organization."),
  },
  {
    name: "model_404",
    tool: "claude",
    status: 404,
    headers: () => ({}),
    body: () => claudeBody("not_found_error", `model: ${CLAUDE_MODEL}`),
  },
  {
    name: "api_usage_limit",
    tool: "codex",
    status: 429,
    headers: () => ({}),
    body: () =>
      JSON.stringify({
        error: {
          type: "usage_limit_reached",
          message: "The usage limit has been reached",
          plan_type: "plus",
          resets_at: resetAt(),
          resets_in_seconds: 7200,
        },
      }),
  },
  {
    name: "api_quota",
    tool: "codex",
    status: 429,
    headers: () => ({}),
    body: () =>
      codexError(
        "insufficient_quota",
        "insufficient_quota",
        "You exceeded your current quota, please check your plan and billing details.",
      ),
  },
  {
    name: "api_rate",
    tool: "codex",
    status: 429,
    headers: () => ({ "retry-after": "1" }),
    body: () =>
      codexError(
        "requests",
        "rate_limit_exceeded",
        `Rate limit reached for ${CODEX_MODEL} in organization org-x on tokens per min (TPM): Limit 1, Used 1, Requested 1. Please try again in 1s.`,
      ),
  },
  {
    name: "api_401",
    tool: "codex",
    status: 401,
    headers: () => ({}),
    body: () =>
      codexError(
        "invalid_request_error",
        "invalid_api_key",
        "Incorrect API key provided: sk-fake. You can find your API key at https://platform.openai.com/account/api-keys.",
      ),
  },
  {
    name: "api_404",
    tool: "codex",
    status: 404,
    headers: () => ({}),
    body: () =>
      codexError(
        "invalid_request_error",
        "model_not_found",
        `The model \`${CODEX_MODEL}\` does not exist or you do not have access to it.`,
      ),
  },
];

/** The folder names a case's answers belong in, for the given tool version. */
export function foldersFor(tool, version) {
  return tool === "claude" ? [`claude-${version}`] : [`codex-exec-${version}`, `codex-app-server-${version}`];
}

/** The first x.y.z in a tool's --version output ("codex-cli 0.159.2" gives "0.159.2"). */
export function versionFrom(text) {
  const match = String(text).match(/\d+\.\d+\.\d+/);
  if (!match) throw new Error(`no x.y.z version in: ${String(text).trim()}`);
  return match[0];
}

/**
 * The pure version guard. Given the two pinned versions and the fixture folders with their
 * files, it returns the problems; an empty list means every case has its recording. A problem
 * always names the command that records again.
 */
export function checkRecordings(claudeVersion, codexVersion, folders) {
  const problems = [];
  const expected = [
    ...foldersFor("claude", claudeVersion).map((folder) => ({ folder, tool: "claude" })),
    ...foldersFor("codex", codexVersion).map((folder) => ({ folder, tool: "codex" })),
  ];
  const byName = new Map(folders.map((entry) => [entry.name, entry.files]));
  const fix = "run `npm run record:provider-errors`";

  for (const { folder, tool } of expected) {
    const files = byName.get(folder);
    if (!files) {
      problems.push(`missing folder ${folder}: ${fix}`);
      continue;
    }
    const expectedFiles = new Set(CASES.filter((entry) => entry.tool === tool).map((entry) => `${entry.name}.jsonl`));
    const actualFiles = new Set(files);
    for (const file of expectedFiles) {
      if (!actualFiles.has(file)) problems.push(`missing file ${folder}/${file}: ${fix}`);
    }
    for (const file of actualFiles) {
      if (!expectedFiles.has(file)) problems.push(`file ${folder}/${file} has no case: ${fix}`);
    }
  }

  return problems;
}

/** Replaces the values that differ between runs, so a second recording gives the same bytes. */
export function normalize(text) {
  return String(text)
    .replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:PORT")
    .replace(/resets \d{1,2}(?::\d{2})?\s?(?:am|pm)/gi, "resets RESET")
    .replace(/try again at \d{1,2}(?::\d{2})?\s?(?:am|pm)/gi, "try again at RESET");
}

/**
 * A streaming UTF-8 decoder. A pipe can split a multibyte character across two chunks, so
 * decoding each chunk on its own would replace the character in the recording; StringDecoder
 * holds the partial bytes until the rest arrives.
 */
export function createUtf8Decoder() {
  const decoder = new StringDecoder("utf8");
  return {
    write(chunk) {
      return decoder.write(chunk);
    },
    end() {
      return decoder.end();
    },
  };
}

function runTool(command, args, { env, cwd, timeoutMs = RUN_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const stdoutDecoder = createUtf8Decoder();
    const stderrDecoder = createUtf8Decoder();
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += stdoutDecoder.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += stderrDecoder.write(chunk);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
      if (timedOut) reject(new Error(`${command} ${args[0] ?? ""} timed out after ${timeoutMs}ms`));
      else resolve({ code, stdout, stderr });
    });
  });
}

function baseEnv(home) {
  return { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: home };
}

function codexEnv(home) {
  return { ...baseEnv(home), CODEX_HOME: join(home, ".codex"), OPENAI_API_KEY: CODEX_KEY };
}

function codexProviderConfig(port) {
  return `model_providers.fake={name="fake",base_url="http://127.0.0.1:${port}/v1",env_key="OPENAI_API_KEY",wire_api="responses",request_max_retries=0,stream_max_retries=0}`;
}

function parseLines(text) {
  const events = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      // A non-JSON line is not a stream event.
    }
  }
  return events;
}

function startServer(definition) {
  return new Promise((resolve, reject) => {
    const server = createServer((request, response) => {
      request.resume();
      response.writeHead(definition.status, definition.headers());
      response.end(definition.body());
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: server.address().port });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  });
}

/** One run with its own server and its own temporary HOME. */
async function withRecording(definition, run) {
  const { server, port } = await startServer(definition);
  const home = mkdtempSync(join(tmpdir(), "record-provider-errors-"));
  try {
    mkdirSync(join(home, ".codex"), { recursive: true });
    mkdirSync(join(home, "w"), { recursive: true });
    return await run(port, home);
  } finally {
    await closeServer(server);
    rmSync(home, { recursive: true, force: true });
  }
}

async function recordClaude(definition, port, home) {
  const args = [
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    CLAUDE_MODEL,
    "--max-turns",
    "5",
    "-p",
    PROMPT,
  ];
  const env = {
    ...baseEnv(home),
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
    CLAUDE_CODE_OAUTH_TOKEN: CLAUDE_TOKEN,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
  const { code, stdout, stderr } = await runTool("claude", args, { env, cwd: home });
  const result = parseLines(stdout)
    .filter((event) => event && event.type === "result")
    .pop();
  if (!result) throw new Error(`claude ${definition.name}: no result event (exit ${code}): ${stderr.trim()}`);
  const reduced = {};
  for (const key of ["type", "subtype", "is_error", "api_error_status", "api_error", "result"]) {
    if (result[key] !== undefined) reduced[key] = result[key];
  }
  return [reduced];
}

async function recordCodexExec(definition, port, home) {
  const args = [
    "exec",
    "--json",
    "--skip-git-repo-check",
    "-m",
    CODEX_MODEL,
    "-c",
    codexProviderConfig(port),
    "-c",
    'model_provider="fake"',
    PROMPT,
  ];
  const { code, stdout, stderr } = await runTool("codex", args, { env: codexEnv(home), cwd: join(home, "w") });
  const kept = parseLines(stdout).filter((event) => event && (event.type === "error" || event.type === "turn.failed"));
  if (!kept.length) throw new Error(`codex exec ${definition.name}: no error event (exit ${code}): ${stderr.trim()}`);
  return kept;
}

function recordCodexAppServer(definition, port, home) {
  return new Promise((resolve, reject) => {
    const child = spawn("codex", ["app-server", "-c", codexProviderConfig(port)], {
      env: codexEnv(home),
      cwd: join(home, "w"),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buffer = "";
    let stderr = "";
    let settled = false;
    const collected = [];
    const stdoutDecoder = createUtf8Decoder();
    const stderrDecoder = createUtf8Decoder();
    const timer = setTimeout(() => finish(new Error(`codex app-server ${definition.name}: timed out`)), RUN_TIMEOUT_MS);

    const send = (message) => {
      if (!settled) child.stdin.write(`${JSON.stringify(message)}\n`);
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      if (error) reject(error);
      else if (!collected.length) reject(new Error(`codex app-server ${definition.name}: no failed turn event`));
      else resolve(collected);
    };

    const reduceError = (params) => ({
      method: "error",
      params: {
        error: { message: params?.error?.message, codexErrorInfo: params?.error?.codexErrorInfo },
        willRetry: params?.willRetry,
        threadId: "THREAD",
        turnId: "TURN",
      },
    });
    const reduceCompleted = (params) => ({
      method: "turn/completed",
      params: {
        threadId: "THREAD",
        turn: {
          id: "TURN",
          status: params?.turn?.status,
          error: { message: params?.turn?.error?.message, codexErrorInfo: params?.turn?.error?.codexErrorInfo },
        },
      },
    });

    const handle = (message) => {
      if (!message || typeof message !== "object") return;
      if (message.id === 1) {
        if (message.error) return finish(new Error(`codex app-server ${definition.name}: initialize failed`));
        send({ method: "initialized" });
        send({
          id: 2,
          method: "thread/start",
          params: {
            model: CODEX_MODEL,
            modelProvider: "fake",
            cwd: join(home, "w"),
            approvalPolicy: "never",
            sandbox: "read-only",
            ephemeral: true,
          },
        });
        return;
      }
      if (message.id === 2) {
        const threadId = message.result?.thread?.id;
        if (typeof threadId !== "string") {
          return finish(new Error(`codex app-server ${definition.name}: no thread id`));
        }
        send({
          id: 3,
          method: "turn/start",
          params: {
            threadId,
            input: [{ type: "text", text: PROMPT }],
            model: CODEX_MODEL,
            approvalPolicy: "never",
          },
        });
        return;
      }
      if (message.id === 3) {
        if (message.error) return finish(new Error(`codex app-server ${definition.name}: turn/start failed`));
        return;
      }
      if (message.method === "error") {
        collected.push(reduceError(message.params));
        return;
      }
      if (message.method === "turn/completed") {
        const turn = message.params?.turn;
        if (turn && (turn.status === "failed" || turn.error !== undefined)) {
          collected.push(reduceCompleted(message.params));
        }
        finish();
      }
    };

    child.stdout.on("data", (chunk) => {
      buffer += stdoutDecoder.write(chunk);
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        try {
          handle(JSON.parse(line));
        } catch {
          // A non-JSON line is not a protocol message.
        }
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += stderrDecoder.write(chunk);
    });
    // A write after the child exits is reported by the close handler, not as an unhandled error.
    child.stdin.on("error", () => {});
    child.on("error", (error) => finish(error));
    child.on("close", () => {
      buffer += stdoutDecoder.end();
      stderr += stderrDecoder.end();
      if (!settled) finish(new Error(`codex app-server ${definition.name}: exited before turn/completed: ${stderr.trim()}`));
    });

    send({
      id: 1,
      method: "initialize",
      params: {
        clientInfo: { name: "t", title: "t", version: "1" },
        capabilities: { experimentalApi: true },
      },
    });
  });
}

function writeRecording(folder, name, records) {
  const directory = join(FIXTURES_DIR, folder);
  mkdirSync(directory, { recursive: true });
  const text = records.map((record) => normalize(typeof record === "string" ? record : JSON.stringify(record))).join("\n");
  writeFileSync(join(directory, `${name}.jsonl`), `${text}\n`);
}

async function main() {
  const claudeVersion = versionFrom((await runTool("claude", ["--version"], { env: baseEnv(tmpdir()) })).stdout);
  const codexVersion = versionFrom((await runTool("codex", ["--version"], { env: baseEnv(tmpdir()) })).stdout);
  console.log(`Recording Claude Code ${claudeVersion} and Codex ${codexVersion} into ${FIXTURES_DIR}`);

  for (const definition of CASES) {
    if (definition.tool === "claude") {
      const records = await withRecording(definition, (port, home) => recordClaude(definition, port, home));
      writeRecording(`claude-${claudeVersion}`, definition.name, records);
    } else {
      const execRecords = await withRecording(definition, (port, home) => recordCodexExec(definition, port, home));
      writeRecording(`codex-exec-${codexVersion}`, definition.name, execRecords);
      const appServerRecords = await withRecording(definition, (port, home) =>
        recordCodexAppServer(definition, port, home),
      );
      writeRecording(`codex-app-server-${codexVersion}`, definition.name, appServerRecords);
    }
    console.log(`recorded ${definition.name} (${definition.tool})`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
