/** One exclusive durable owner of the merge capture for owner/repo#PR (AII-2349). */
import * as restate from "@restatedev/restate-sdk";
import * as clients from "@restatedev/restate-sdk-clients";
import { serde } from "@restatedev/restate-sdk-zod";
import { z } from "zod";
import { getAppSlug, getInstallationToken } from "../github-app-auth.js";
import { capturePrMerge, markCaptureGone, MergeGoneError } from "../merge-capture.js";
import { RESTATE_INGRESS_BASE_URL } from "./server.js";

const MERGE_CAPTURE_TIMEOUT_MS = 5000;
/** The step gives up after this many attempts (the initial one included). */
const CAPTURE_MAX_RETRY_ATTEMPTS = 5;

export interface MergeCaptureInput { issueId: string | null }
export type MergeCaptureResult = "captured" | "gone" | "failed";

export interface MergeCaptureDeps {
  appId: string;
  privateKey: string;
  getInstallationToken: typeof getInstallationToken;
  getAppSlug: typeof getAppSlug;
  capturePrMerge: typeof capturePrMerge;
  markCaptureGone: typeof markCaptureGone;
}

export function createMergeCapture(deps: MergeCaptureDeps) {
  return restate.object({ name: "MergeCapture", handlers: {
    capture: restate.handlers.object.exclusive({ input: serde.zod(z.object({ issueId: z.string().nullable() }).strict()) },
      async (ctx: restate.ObjectContext, input: MergeCaptureInput): Promise<MergeCaptureResult> => {
        const match = /^([^/]+)\/([^/#]+)#(\d+)$/.exec(ctx.key);
        if (!match) return "failed";
        const [, owner, repo, number] = match;
        const repoFull = `${owner}/${repo}`;
        const prNumber = Number(number);
        let outcome: "captured" | "gone";
        try {
          // The step returns only its outcome, so the token it reads never reaches the journal.
          // A gone pull request is caught inside the step so the retry policy does not retry it.
          outcome = await ctx.run("capture merge", async () => {
            const token = await deps.getInstallationToken(deps.appId, deps.privateKey, owner!);
            let appBotLogin: string | undefined;
            try {
              appBotLogin = `${await deps.getAppSlug(deps.appId, deps.privateKey)}[bot]`;
            } catch {
              // An unknown App identity only means runner commits are not bucketed separately.
            }
            try {
              await deps.capturePrMerge({
                repo: repoFull,
                prNumber,
                issueId: input.issueId ?? undefined,
                token,
                appBotLogin,
              });
              return "captured";
            } catch (err) {
              if (err instanceof MergeGoneError) return "gone";
              throw err;
            }
          }, { maxRetryAttempts: CAPTURE_MAX_RETRY_ATTEMPTS });
        } catch (err) {
          // Only exhausted retries may abandon the capture. Runtime suspension and
          // invocation cancellation must unwind unchanged.
          if (!(err instanceof restate.TerminalError) || err.code === 409) throw err;
          ctx.console.warn(`[merge-capture] ${ctx.key} failed`);
          return "failed";
        }
        if (outcome === "gone") {
          await ctx.run("mark gone", async () => {
            deps.markCaptureGone(repoFull, prNumber);
          });
          return "gone";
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

export interface MergeCaptureJob {
  repo: string;
  prNumber: number;
  issueId: string | null;
  sentAt: number;
}

export interface MergeCaptureSenderDeps {
  canStartWork: () => boolean;
  send: (key: string, input: MergeCaptureInput, opts?: { idempotencyKey?: string }) => Promise<unknown>;
}

/**
 * The poll-loop caller: one one-way send per row selected by `mergesToCapture`. The idempotency
 * key names the row and the tick's `sentAt`, so a repeated send for the same row in the same
 * tick still runs the capture once. Returns `true` when the send was accepted and `false` when
 * Restate cannot start work; a `false` leaves the row's marker unset for a later tick.
 */
export function createMergeCaptureSender(deps: MergeCaptureSenderDeps) {
  return async (job: MergeCaptureJob): Promise<boolean> => {
    if (!deps.canStartWork()) {
      console.warn("[merge-capture] Restate cannot start work; merge capture skipped");
      return false;
    }
    await deps.send(`${job.repo}#${job.prNumber}`, { issueId: job.issueId }, {
      idempotencyKey: `merge-capture:${job.repo}#${job.prNumber}:${job.sentAt}`,
    });
    return true;
  };
}
