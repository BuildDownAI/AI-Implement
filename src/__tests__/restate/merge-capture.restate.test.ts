import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as clients from "@restatedev/restate-sdk-clients";
import { MergeGoneError } from "../../merge-capture.js";
import {
  createMergeCapture,
  type MergeCaptureDefinition,
  type MergeCaptureInput,
} from "../../restate/merge-capture.js";
import {
  VARIANTS,
  callObject,
  eventually,
  journalEntries,
  journalText,
  queryInvocations,
  startVariants,
  stopAll,
  type RestateEnvironment,
} from "./harness.js";

const SECRET = "PRIVATE-MERGE-CAPTURE-SECRET";

describe("MergeCapture durable ownership", () => {
  let environments: Map<string, RestateEnvironment>;
  const token = vi.fn();
  const slug = vi.fn();
  const capture = vi.fn();
  const markGone = vi.fn();
  beforeEach(() => {
    token.mockReset().mockResolvedValue(SECRET);
    slug.mockReset().mockResolvedValue("my-app");
    capture.mockReset().mockResolvedValue(undefined);
    markGone.mockReset();
  });
  beforeAll(async () => {
    environments = await startVariants([createMergeCapture({ appId: "app", privateKey: SECRET,
      getInstallationToken: token, getAppSlug: slug, capturePrMerge: capture, markCaptureGone: markGone })]);
  }, 60_000);
  afterAll(async () => { await stopAll(environments); });

  for (const [variant] of VARIANTS) describe(variant, () => {
    const env = () => environments.get(variant)!;
    const key = () => `owner/repo-${randomUUID()}#42`;
    const client = (objectKey: string) =>
      clients.connect({ url: env().baseUrl() }).objectSendClient<MergeCaptureDefinition>({ name: "MergeCapture" }, objectKey);
    const captureOne = (objectKey: string, issueId: string | null = null) =>
      callObject<string>(env().baseUrl(), "MergeCapture", objectKey, "capture", { issueId });
    const completedInvocations = (objectKey: string, count: number) =>
      eventually(
        () => queryInvocations(env().adminAPIBaseUrl(),
          `target_service_name = 'MergeCapture' AND target_service_key = '${objectKey}' AND status = 'completed'`),
        (found) => found.length >= count,
        { label: `${count} completed MergeCapture invocation(s)` },
      );

    it("runs one capture for a send", async () => {
      const objectKey = key();
      const sent = await client(objectKey).capture(
        { issueId: "issue-1" },
        clients.rpc.sendOpts<MergeCaptureInput>({ idempotencyKey: randomUUID() }),
      );
      expect(sent.invocationId).toBeTruthy();
      await completedInvocations(objectKey, 1);
      expect(capture).toHaveBeenCalledTimes(1);
      expect(capture).toHaveBeenCalledExactlyOnceWith({
        repo: objectKey.split("#")[0],
        prNumber: 42,
        issueId: "issue-1",
        token: SECRET,
        appBotLogin: "my-app[bot]",
      });
    });

    it("marks a gone pull request and answers gone after one capture", async () => {
      capture.mockRejectedValue(new MergeGoneError(404));
      const objectKey = key();

      expect(await captureOne(objectKey)).toBe("gone");
      expect(capture).toHaveBeenCalledTimes(1);
      expect(markGone).toHaveBeenCalledExactlyOnceWith(objectKey.split("#")[0], 42);
    });

    it("fails after exactly five attempts when the capture always throws", async () => {
      capture.mockRejectedValue(new Error("capture unavailable"));

      expect(await captureOne(key())).toBe("failed");
      expect(capture).toHaveBeenCalledTimes(5);
      expect(markGone).not.toHaveBeenCalled();
    });

    it("deduplicates two sends that share an idempotency key", async () => {
      const objectKey = key();
      const opts = clients.rpc.sendOpts<MergeCaptureInput>({ idempotencyKey: randomUUID() });
      const first = await client(objectKey).capture({ issueId: "issue-1" }, opts);
      const second = await client(objectKey).capture({ issueId: "issue-1" }, opts);
      expect(first.invocationId).toBe(second.invocationId);
      const rows = await completedInvocations(objectKey, 1);
      expect(rows).toHaveLength(1);
      expect(capture).toHaveBeenCalledTimes(1);
    });

    it("never journals the GitHub token", async () => {
      const objectKey = key();
      expect(await captureOne(objectKey)).toBe("captured");
      const rows = await eventually(
        () => queryInvocations(env().adminAPIBaseUrl(),
          `target_service_name = 'MergeCapture' AND target_service_key = '${objectKey}'`),
        (found) => found.length > 0,
        { label: "MergeCapture invocation" },
      );
      for (const row of rows) {
        expect(journalText(await journalEntries(env().adminAPIBaseUrl(), String(row.id)))).not.toContain(SECRET);
      }
    });
  });
});
