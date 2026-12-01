// The recorded exchanges of `deliver_github_webhook` (AII-2181): each
// docs/contracts/deliver_github_webhook/<scenario>.json holds one `{ request, status, response }`
// made through the real admin route and the real tool handler, as the BuildDown control plane's
// `service` caller. The control plane copies these files and replays them, so a change must be on
// purpose: regenerate with
// UPDATE_CONTRACT_FIXTURES=1 npx vitest run src/__tests__/deliver-github-webhook-contract.test.ts
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type * as restate from "@restatedev/restate-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import type * as ConfigModule from "../config.js";
import type * as LogModule from "../log.js";
import type * as ToolsModule from "../restate/tools.js";
import type { ReviewFixIngressClient } from "../restate/review-fix-client.js";
import { DeliverGithubWebhookArgsSchema, DELIVER_GITHUB_WEBHOOK_MAX_BYTES } from "../restate/tools.js";
import { makeMapping } from "./helpers/builders.js";
import { testDb } from "./helpers/test-db.js";
import { checkExchange, recordExchange, type Exchange } from "./contract-recorder.js";

const DIR = new URL("../../docs/contracts/deliver_github_webhook/", import.meta.url);
const REPO = "org/repo";
const PR_URL = `https://github.com/${REPO}/pull/42`;
const PR = { number: 42, html_url: PR_URL, head: { ref: "ai-implement/aii-1-fix", sha: "current" } };
const REVIEW_EVENT = {
  event: "pull_request_review",
  deliveryId: "cp-delivery-1",
  payload: {
    action: "submitted",
    repository: { full_name: REPO },
    pull_request: PR,
    installation: { id: 123 },
    review: { id: 7, state: "changes_requested", body: "Fix the race.", user: { login: "human", type: "User" } },
  },
};
const ARGS = { event: REVIEW_EVENT.event, deliveryId: REVIEW_EVENT.deliveryId, payload: REVIEW_EVENT.payload };

let config: typeof ConfigModule;
let log: typeof LogModule;
let tools: typeof ToolsModule;

beforeEach(async () => {
  ({ config, log } = (await testDb({
    modules: { config: () => import("../config.js"), log: () => import("../log.js") },
  })).modules);
  tools = await import("../restate/tools.js");
  vi.stubEnv("GITHUB_TOKEN_SOURCE", "builddown");
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

/** A mapping for org/repo and one finished dispatch for PR #42, so review events match it. */
function seedMappedRepo(): void {
  config.upsertMapping("AII", makeMapping({ owner: "org", repo: "repo" }));
  const id = log.appendLog({ issueId: "issue-1", issueIdentifier: "AII-1", repo: REPO });
  log.updateJobStatus(id, "completed", "success", PR_URL);
}

/** The review-fix ingress seam: `accepted` forwards, `duplicate` reports the rail already recorded it. */
function ingress(status: "accepted" | "duplicate"): ReviewFixIngressClient {
  return {
    feedback: vi.fn(async () => ({ status })),
    result: vi.fn(async () => ({ status: "unavailable" as const })),
    cancel: vi.fn(async () => ({ status: "accepted" as const })),
  };
}

function textOf(recorded: Exchange): string {
  return recorded.response.body.content[0].text;
}

it("records handled (a forwarded review event)", async () => {
  seedMappedRepo();
  tools.setGithubWebhookToolDeps(() => ({ reviewFixIngress: ingress("accepted") }));
  const recorded = await recordExchange("deliver_github_webhook", { args: ARGS }, { scope: "orchestrator:webhooks" });
  expect(recorded.request).toEqual({ method: "POST", path: "/api/tools/deliver_github_webhook", body: { args: ARGS } });
  expect(recorded.response.body.isError).toBeFalsy();
  expect(JSON.parse(textOf(recorded))).toEqual({ status: "handled" });
  checkExchange("deliver_github_webhook", "handled", recorded);
});

it("records ignored-unmapped-repo (an /ai-implement comment on a repo with no mapping)", async () => {
  tools.setGithubWebhookToolDeps(() => ({}));
  const args = {
    event: "issue_comment",
    deliveryId: "cp-delivery-unmapped",
    payload: {
      action: "created",
      repository: { full_name: "other/repo" },
      issue: { number: 9, html_url: "https://github.com/other/repo/pull/9", pull_request: {} },
      comment: { id: 1, body: "/ai-implement", user: { login: "human", type: "User" } },
    },
  };
  const recorded = await recordExchange("deliver_github_webhook", { args }, { scope: "orchestrator:webhooks" });
  expect(recorded.response.body.isError).toBeFalsy();
  expect(JSON.parse(textOf(recorded))).toEqual({ status: "ignored", reason: "no_mapping" });
  checkExchange("deliver_github_webhook", "ignored-unmapped-repo", recorded);
});

it("records duplicate (the review-fix ingress already recorded the event)", async () => {
  seedMappedRepo();
  tools.setGithubWebhookToolDeps(() => ({ reviewFixIngress: ingress("duplicate") }));
  const recorded = await recordExchange("deliver_github_webhook", { args: ARGS }, { scope: "orchestrator:webhooks" });
  expect(recorded.response.body.isError).toBeFalsy();
  expect(JSON.parse(textOf(recorded))).toEqual({ status: "duplicate" });
  checkExchange("deliver_github_webhook", "duplicate", recorded);
});

it("records unavailable (the review-fix ingress is unreachable, 503)", async () => {
  seedMappedRepo();
  tools.setGithubWebhookToolDeps(() => ({}));
  const recorded = await recordExchange("deliver_github_webhook", { args: ARGS }, { scope: "orchestrator:webhooks" });
  expect(recorded.response.body.isError).toBeFalsy();
  expect(JSON.parse(textOf(recorded))).toEqual({ status: "unavailable" });
  checkExchange("deliver_github_webhook", "unavailable", recorded);
});

it("records unavailable-502 (a KG PR-check enqueue failure is a retryable 5xx, not handled)", async () => {
  tools.setGithubWebhookToolDeps(() => ({
    kgPrCheck: {
      kgSourceRepo: "acme/kg",
      kgBaseRepo: null,
      githubAppId: "app",
      githubAppPrivateKey: "key",
      enqueueDryRun: vi.fn(async () => ({ status: "unavailable" as const })),
    },
  }));
  const args = {
    event: "pull_request",
    deliveryId: "cp-delivery-kg",
    payload: {
      action: "opened",
      repository: { full_name: "acme/kg" },
      // An upstream-merge branch is guard-relevant whatever it changes, so no files are read.
      pull_request: { number: 7, head: { sha: "b".repeat(40), ref: "kg-upstream/merge" } },
    },
  };
  const recorded = await recordExchange("deliver_github_webhook", { args }, { scope: "orchestrator:webhooks" });
  expect(recorded.response.body.isError).toBeFalsy();
  expect(JSON.parse(textOf(recorded))).toEqual({ status: "unavailable" });
  checkExchange("deliver_github_webhook", "unavailable-502", recorded);
});

it("records not-builddown-mode (nothing is handled without GITHUB_TOKEN_SOURCE=builddown)", async () => {
  vi.stubEnv("GITHUB_TOKEN_SOURCE", "");
  seedMappedRepo();
  tools.setGithubWebhookToolDeps(() => ({ reviewFixIngress: ingress("accepted") }));
  const recorded = await recordExchange("deliver_github_webhook", { args: ARGS }, { scope: "orchestrator:webhooks" });
  expect(recorded.response.body.isError).toBeFalsy();
  expect(JSON.parse(textOf(recorded))).toEqual({ status: "not in builddown mode" });
  checkExchange("deliver_github_webhook", "not-builddown-mode", recorded);
});

it("records too-large (serialized args over 1 MiB are refused with a typed error)", async () => {
  tools.setGithubWebhookToolDeps(() => ({}));
  const args = { event: "push", deliveryId: "cp-delivery-large", payload: { blob: "x".repeat(DELIVER_GITHUB_WEBHOOK_MAX_BYTES) } };
  expect(Buffer.byteLength(JSON.stringify(args), "utf8")).toBeGreaterThan(DELIVER_GITHUB_WEBHOOK_MAX_BYTES);
  const recorded = await recordExchange("deliver_github_webhook", { args }, { scope: "orchestrator:webhooks" });
  expect(recorded.response.body.isError).toBe(true);
  expect(textOf(recorded)).toBe("payload-too-large");
  checkExchange("deliver_github_webhook", "too-large", recorded);
});

it("records forbidden (a read-scoped service token has no webhooks grant)", async () => {
  tools.setGithubWebhookToolDeps(() => ({}));
  const recorded = await recordExchange("deliver_github_webhook", { args: ARGS }, { scope: "orchestrator:read" });
  expect(recorded.response.body.isError).toBe(true);
  expect(textOf(recorded)).toBe("forbidden: deliver_github_webhook requires the webhooks grant");
  checkExchange("deliver_github_webhook", "forbidden", recorded);
});

it("records the argument schema", () => {
  const text = `${JSON.stringify(z.toJSONSchema(DeliverGithubWebhookArgsSchema), null, 2)}\n`;
  if (process.env.UPDATE_CONTRACT_FIXTURES === "1") {
    mkdirSync(DIR, { recursive: true });
    writeFileSync(new URL("args.schema.json", DIR), text);
    return;
  }
  const hint = "Regenerate with UPDATE_CONTRACT_FIXTURES=1 npx vitest run src/__tests__/deliver-github-webhook-contract.test.ts, and tell the control plane: it copies this file.";
  expect(readFileSync(new URL("args.schema.json", DIR), "utf8"), hint).toBe(text);
});

function fakeContext(handlerName: string): restate.Context {
  return {
    request: () => ({ target: { handler: handlerName } }),
    run: async (name: unknown, action?: unknown) => (typeof name === "function" ? (name as () => unknown) : (action as () => unknown))(),
  } as unknown as restate.Context;
}

const ARGS_BASE = { event: "push", deliveryId: "boundary", payload: { blob: "" } };

it("refuses a human admin and a human user without the webhooks grant, before dispatch", async () => {
  vi.stubEnv("GITHUB_TOKEN_SOURCE", "");
  tools.setGithubWebhookToolDeps(() => ({}));
  for (const caller of [
    { kind: "human", email: "admin@example.com", role: "admin", grants: [] },
    { kind: "human", email: "user@example.com", role: "user", grants: [] },
  ] as const) {
    const result = await tools.deliverGithubWebhookTool(fakeContext("deliver_github_webhook"), { caller, args: ARGS_BASE });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("forbidden: deliver_github_webhook requires the webhooks grant");
  }
});

it("accepts serialized args at exactly 1 MiB and refuses one byte over", async () => {
  vi.stubEnv("GITHUB_TOKEN_SOURCE", "");
  tools.setGithubWebhookToolDeps(() => ({}));
  const overhead = Buffer.byteLength(JSON.stringify(ARGS_BASE), "utf8");
  const atLimit = { ...ARGS_BASE, payload: { blob: "x".repeat(DELIVER_GITHUB_WEBHOOK_MAX_BYTES - overhead) } };
  const overLimit = { ...ARGS_BASE, payload: { blob: "x".repeat(DELIVER_GITHUB_WEBHOOK_MAX_BYTES - overhead + 1) } };
  expect(Buffer.byteLength(JSON.stringify(atLimit), "utf8")).toBe(DELIVER_GITHUB_WEBHOOK_MAX_BYTES);
  expect(Buffer.byteLength(JSON.stringify(overLimit), "utf8")).toBe(DELIVER_GITHUB_WEBHOOK_MAX_BYTES + 1);

  const caller = { kind: "service", email: null, role: "user", grants: ["webhooks"] } as const;
  const at = await tools.deliverGithubWebhookTool(fakeContext("deliver_github_webhook"), { caller, args: atLimit });
  expect(at.isError).toBeFalsy();
  expect(JSON.parse(at.content[0].text)).toEqual({ status: "not in builddown mode" });

  const over = await tools.deliverGithubWebhookTool(fakeContext("deliver_github_webhook"), { caller, args: overLimit });
  expect(over.isError).toBe(true);
  expect(over.content[0].text).toBe("payload-too-large");
});

// ---------------------------------------------------------------------------
// Behavioral coverage beyond the recorded scenarios. These use the real registered
// handler (through the admin route's ingress serde where the wire shape matters), and
// assert that rejected or guarded calls never reach dispatch or the review-fix ingress.
// ---------------------------------------------------------------------------

type ToolInput = Parameters<typeof ToolsModule.deliverGithubWebhookTool>[1];

const WEBHOOKS_CALLER = { kind: "service", email: null, role: "user", grants: ["webhooks"] } as const;

async function invoke(args: ToolInput["args"], caller: ToolInput["caller"] = WEBHOOKS_CALLER) {
  return tools.deliverGithubWebhookTool(fakeContext("deliver_github_webhook"), { caller, args });
}

async function spyDispatch() {
  const webhook = await import("../webhook.js");
  return vi.spyOn(webhook, "dispatchGitHubEvent");
}

it("passes the event, delivery id, payload, and bound dependencies to dispatch unchanged", async () => {
  const dispatch = await spyDispatch();
  dispatch.mockResolvedValue({ code: 200, body: {}, status: "handled" });
  const deps = { appId: "app", privateKey: "key" };
  tools.setGithubWebhookToolDeps(() => deps);

  const result = await invoke(ARGS);

  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(dispatch).toHaveBeenCalledWith(
    { event: ARGS.event, deliveryId: ARGS.deliveryId, payload: ARGS.payload },
    deps,
  );
  expect(JSON.parse(result.content[0].text)).toEqual({ status: "handled" });
});

it("resolves the bound dependencies freshly for every call, so live settings changes apply", async () => {
  const dispatch = await spyDispatch();
  dispatch.mockResolvedValue({ code: 200, body: {}, status: "handled" });
  const deps = vi.fn()
    .mockReturnValueOnce({ kgPrCheck: { kgBaseRepo: "org/old" } })
    .mockReturnValueOnce({ kgPrCheck: { kgBaseRepo: "org/new" } });
  tools.setGithubWebhookToolDeps(deps);

  await invoke(ARGS);
  await invoke(ARGS);

  expect(deps).toHaveBeenCalledTimes(2);
  expect(dispatch.mock.calls[0]?.[1]).toMatchObject({ kgPrCheck: { kgBaseRepo: "org/old" } });
  expect(dispatch.mock.calls[1]?.[1]).toMatchObject({ kgPrCheck: { kgBaseRepo: "org/new" } });
});

it("forwards the dispatcher's ignored reason", async () => {
  const dispatch = await spyDispatch();
  dispatch.mockResolvedValue({ code: 200, body: { ignored: true, reason: "no pull request link" }, status: "ignored", reason: "no pull request link" });
  tools.setGithubWebhookToolDeps(() => ({}));

  const result = await invoke(ARGS);

  expect(JSON.parse(result.content[0].text)).toEqual({ status: "ignored", reason: "no pull request link" });
});

it("turns a dispatcher 4xx into a typed error, not a handled answer", async () => {
  const dispatch = await spyDispatch();
  tools.setGithubWebhookToolDeps(() => ({}));
  const args = {
    event: "pull_request",
    deliveryId: "cp-delivery-4xx",
    // A merged PR missing html_url/head/merge_commit_sha is the dispatcher's 400 path.
    payload: { action: "closed", repository: { full_name: REPO }, pull_request: { number: 1, merged: true } },
  };

  const result = await invoke(args);

  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toMatch(/^webhook-dispatch-failed: 400 /);
});

it.each([
  ["a string", "not-an-object"],
  ["null", null],
  ["an array", [1, 2, 3]],
])("rejects %s payload at the registered handler's serde, before dispatch", async (_label, payload) => {
  const dispatch = await spyDispatch();
  tools.setGithubWebhookToolDeps(() => ({}));
  const recorded = await recordExchange("deliver_github_webhook", {
    args: { event: "push", deliveryId: "cp-delivery-malformed", payload },
  }, { scope: "orchestrator:webhooks" });

  expect(recorded.response.body.isError).toBe(true);
  expect(textOf(recorded)).toContain("Failed to deserialize input");
  expect(dispatch).not.toHaveBeenCalled();
});

it("sizes the 1 MiB cap in UTF-8 bytes, not characters", async () => {
  vi.stubEnv("GITHUB_TOKEN_SOURCE", "");
  tools.setGithubWebhookToolDeps(() => ({}));
  const withBlob = (blob: string) => ({ event: "push", deliveryId: "multibyte", payload: { blob } });
  const remaining = DELIVER_GITHUB_WEBHOOK_MAX_BYTES - Buffer.byteLength(JSON.stringify(withBlob("")), "utf8");
  const atLimit = "é".repeat(Math.floor(remaining / 2)) + (remaining % 2 === 1 ? "x" : "");
  // The character count is well under the cap; only the byte count reaches it.
  expect(atLimit.length).toBeLessThan(DELIVER_GITHUB_WEBHOOK_MAX_BYTES);
  expect(Buffer.byteLength(JSON.stringify(withBlob(atLimit)), "utf8")).toBe(DELIVER_GITHUB_WEBHOOK_MAX_BYTES);

  const at = await invoke(withBlob(atLimit));
  expect(at.isError).toBeFalsy();
  expect(JSON.parse(at.content[0].text)).toEqual({ status: "not in builddown mode" });

  const dispatch = await spyDispatch();
  const over = await invoke(withBlob(`${atLimit}x`));
  expect(Buffer.byteLength(JSON.stringify(withBlob(`${atLimit}x`)), "utf8")).toBe(DELIVER_GITHUB_WEBHOOK_MAX_BYTES + 1);
  expect(over.isError).toBe(true);
  expect(over.content[0].text).toBe("payload-too-large");
  expect(dispatch).not.toHaveBeenCalled();
});

it("does not de-duplicate: a repeated delivery reaches the review-fix ingress again", async () => {
  seedMappedRepo();
  const forwarded = ingress("accepted");
  tools.setGithubWebhookToolDeps(() => ({ reviewFixIngress: forwarded }));

  const first = await invoke(ARGS);
  const second = await invoke(ARGS);

  expect(forwarded.feedback).toHaveBeenCalledTimes(2);
  expect(forwarded.feedback).toHaveBeenCalledWith(
    expect.anything(),
    expect.anything(),
    { idempotencyKey: ARGS.deliveryId },
  );
  expect(JSON.parse(first.content[0].text)).toEqual({ status: "handled" });
  expect(JSON.parse(second.content[0].text)).toEqual({ status: "handled" });
});

it("passes a duplicate through without adding a second de-duplication", async () => {
  seedMappedRepo();
  const forwarded = ingress("duplicate");
  tools.setGithubWebhookToolDeps(() => ({ reviewFixIngress: forwarded }));

  const first = await invoke(ARGS);
  const second = await invoke(ARGS);

  expect(forwarded.feedback).toHaveBeenCalledTimes(2);
  expect(JSON.parse(first.content[0].text)).toEqual({ status: "duplicate" });
  expect(JSON.parse(second.content[0].text)).toEqual({ status: "duplicate" });
});

it("leaves the review-fix ingress untouched outside builddown mode", async () => {
  vi.stubEnv("GITHUB_TOKEN_SOURCE", "");
  seedMappedRepo();
  const forwarded = ingress("accepted");
  tools.setGithubWebhookToolDeps(() => ({ reviewFixIngress: forwarded }));
  const dispatch = await spyDispatch();

  const result = await invoke(ARGS);

  expect(JSON.parse(result.content[0].text)).toEqual({ status: "not in builddown mode" });
  expect(forwarded.feedback).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
});

it("refuses a human admin/user without the grant before dispatch or ingress", async () => {
  tools.setGithubWebhookToolDeps(() => ({}));
  const forwarded = ingress("accepted");
  tools.setGithubWebhookToolDeps(() => ({ reviewFixIngress: forwarded }));
  const dispatch = await spyDispatch();
  for (const caller of [
    { kind: "human", email: "admin@example.com", role: "admin", grants: [] },
    { kind: "human", email: "user@example.com", role: "user", grants: [] },
  ] as const) {
    const result = await invoke(ARGS, caller);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("forbidden: deliver_github_webhook requires the webhooks grant");
  }
  expect(dispatch).not.toHaveBeenCalled();
  expect(forwarded.feedback).not.toHaveBeenCalled();
});

it("refuses an oversized call before dispatch", async () => {
  tools.setGithubWebhookToolDeps(() => ({}));
  const dispatch = await spyDispatch();
  const result = await invoke({
    event: "push",
    deliveryId: "cp-delivery-large",
    payload: { blob: "x".repeat(DELIVER_GITHUB_WEBHOOK_MAX_BYTES) },
  });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toBe("payload-too-large");
  expect(dispatch).not.toHaveBeenCalled();
});
