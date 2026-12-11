/** One exclusive durable owner of the merge capture for owner/repo#PR (AII-2349). */
import * as restate from "@restatedev/restate-sdk";
import * as clients from "@restatedev/restate-sdk-clients";
import { serde } from "@restatedev/restate-sdk-zod";
import { z } from "zod";
import { getAppSlug, getInstallationToken } from "../github-app-auth.js";
import { capturePrMerge } from "../merge-capture.js";
import { RESTATE_INGRESS_BASE_URL } from "./server.js";

const MERGE_CAPTURE_TIMEOUT_MS = 5000;
/** The step gives up after this many attempts (the initial one included). */
const CAPTURE_MAX_RETRY_ATTEMPTS = 5;

export interface MergeCaptureInput { issueId: string | null }
export type MergeCaptureResult = "captured" | "failed";

export interface MergeCaptureDeps {
  appId: string;
  privateKey: string;
  getInstallationToken: typeof getInstallationToken;
  getAppSlug: typeof getAppSlug;
  capturePrMerge: typeof capturePrMerge;
}

export function createMergeCapture(deps: MergeCaptureDeps) {
  return restate.object({ name: "MergeCapture", handlers: {
    capture: restate.handlers.object.exclusive({ input: serde.zod(z.object({ issueId: z.string().nullable() }).strict()) },
      async (ctx: restate.ObjectContext, input: MergeCaptureInput): Promise<MergeCaptureResult> => {
        const match = /^([^/]+)\/([^/#]+)#(\d+)$/.exec(ctx.key);
        if (!match) return "failed";
        const [, owner, repo, number] = match;
        try {
          // The step returns nothing, so the token it reads never reaches the journal.
          await ctx.run("capture merge", async () => {
            const token = await deps.getInstallationToken(deps.appId, deps.privateKey, owner!);
            let appBotLogin: string | undefined;
            try {
              appBotLogin = `${await deps.getAppSlug(deps.appId, deps.privateKey)}[bot]`;
            } catch {
              // An unknown App identity only means runner commits are not bucketed separately.
            }
            await deps.capturePrMerge({
              repo: `${owner}/${repo}`,
              prNumber: Number(number),
              issueId: input.issueId ?? undefined,
              token,
              appBotLogin,
            });
          }, { maxRetryAttempts: CAPTURE_MAX_RETRY_ATTEMPTS });
        } catch (err) {
          // Only exhausted retries may abandon the capture. Runtime suspension and
          // invocation cancellation must unwind unchanged.
          if (!(err instanceof restate.TerminalError) || err.code === 409) throw err;
          ctx.console.warn(`[merge-capture] ${ctx.key} failed`);
          return "failed";
        }
        return "captured";
      }),
  } });
}
export type MergeCaptureDefinition = ReturnType<typeof createMergeCapture>;

export function mergeCaptureClient() {
  const ingress = clients.connect({ url: RESTATE_INGRESS_BASE_URL });
  return {
    send: async (key: string, input: MergeCaptureInput, opts?: { idempotencyKey?: string }) =>
      ingress.objectSendClient<MergeCaptureDefinition>({ name: "MergeCapture" }, key)
        .capture(input, clients.rpc.sendOpts({ ...opts, timeout: MERGE_CAPTURE_TIMEOUT_MS })),
  };
}

export interface MergeCaptureJob { repo: string; prNumber: number; issueId: string; id: number }

export interface MergeCaptureSenderDeps {
  canStartWork: () => boolean;
  send: (key: string, input: MergeCaptureInput, opts?: { idempotencyKey?: string }) => Promise<unknown>;
}

/**
 * The poll-loop caller: one one-way send per reconciled merge. A merge processed twice sends
 * with the same idempotency key, so the capture still runs once. When Restate cannot start
 * work nothing is sent and the merge has no capture row (AII-2354 starts it from a stored row).
 */
export function createMergeCaptureSender(deps: MergeCaptureSenderDeps) {
  return async (job: MergeCaptureJob): Promise<void> => {
    if (!deps.canStartWork()) {
      console.warn("[merge-capture] Restate cannot start work; merge capture skipped");
      return;
    }
    await deps.send(`${job.repo}#${job.prNumber}`, { issueId: job.issueId }, { idempotencyKey: `merge-capture:${job.id}` });
  };
}
