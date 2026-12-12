import type { RepoMapping } from "./config.js";
import type { TicketingProvider } from "./providers/types.js";
import {
  MAX_RECONCILIATION_ATTEMPTS,
  getPendingReconciliations,
  recordReconciliationFailure,
  updateReconciliationStatus,
} from "./reconciliation.js";
import { findLinkByPr } from "./pr-links.js";
import { markCaptureSent, mergesToCapture, recordMergeForCapture } from "./merge-capture.js";

export function resolvePrMapping(mappings: Record<string, RepoMapping>, repo: string, prNumber: number):
  { scopeKey: string; mapping: RepoMapping } | undefined {
  const link = findLinkByPr(repo, prNumber);
  const candidates = Object.entries(mappings).filter(([, mapping]) => `${mapping.owner}/${mapping.repo}` === repo);
  const entry = link
    ? candidates.find(([key]) => key === link.issue.mappingKey)
    : candidates.length === 1 ? candidates[0] : undefined;
  return entry ? { scopeKey: entry[0], mapping: entry[1] } : undefined;
}

export interface ReconcileDeps {
  /** Resolve a repo to its mapping AND the scope/team key it is registered under —
   *  markMerged needs the authoritative scopeKey (Jira picks its mapping by it). */
  mappingForRepo: (repo: string, prNumber: number) => { scopeKey: string; mapping: RepoMapping } | undefined;
  resolveProvider: (mapping: RepoMapping) => Promise<TicketingProvider>;
  /** Starts one stored capture. Returns whether the send was accepted; absent means rows are
   *  recorded and nothing is sent. */
  captureMerge?: (job: {
    repo: string;
    prNumber: number;
    issueId: string | null;
    sentAt: number;
  }) => Promise<boolean>;
  /** The clock for a tick, so tests can pass `now` without waiting. Defaults to `Date.now`. */
  now?: () => number;
}

/**
 * Drains the reconciliation queue by moving each merged PR's issue to Done.
 * Runs even for paused projects (bookkeeping only). On provider error the row
 * is left pending so the next tick retries it — up to
 * MAX_RECONCILIATION_ATTEMPTS failures, after which it is marked terminally
 * 'failed' (dead-lettered) so a permanent error cannot retry forever.
 */
export async function runReconciliations(deps: ReconcileDeps): Promise<void> {
  const pending = getPendingReconciliations();
  if (pending.length > 0) console.log(`[reconcile] Processing ${pending.length} pending reconciliation(s)`);
  for (const job of pending) {
    try {
      const resolved = deps.mappingForRepo(job.repo, job.prNumber);
      if (!resolved) {
        console.warn(`[reconcile] No mapping for repo ${job.repo}, skipping #${job.id}`);
        updateReconciliationStatus(job.id, "skipped");
        continue;
      }
      const provider = await deps.resolveProvider(resolved.mapping);
      await provider.markMerged(job.issueId, resolved.scopeKey);
      updateReconciliationStatus(job.id, "dispatched");
      console.log(`[reconcile] Marked ${job.issueIdentifier ?? job.issueId} Done (PR #${job.prNumber} in ${job.repo})`);

      // A recording failure must not become a failed reconciliation: markMerged already
      // succeeded, so the row stays dispatched and only the capture is lost. The issue body is
      // read here too: its failure is isolated, because an unknown size is better than no row.
      try {
        let issueDescription: string | null | undefined;
        if (job.issueIdentifier) {
          try {
            issueDescription =
              (await provider.findByKey(job.issueIdentifier, resolved.scopeKey))?.description ?? null;
          } catch (err) {
            console.error(
              `[merge-capture] Failed to read ${job.issueIdentifier} for ${job.repo}#${job.prNumber}:`,
              err,
            );
          }
        }
        recordMergeForCapture({
          repo: job.repo,
          prNumber: job.prNumber,
          issueId: job.issueId,
          issueDescription,
        });
      } catch (err) {
        console.error(
          `[merge-capture] Failed to record merge for ${job.repo}#${job.prNumber}:`,
          err,
        );
      }
    } catch (err) {
      const { attempts, failed } = recordReconciliationFailure(job.id);
      if (failed) {
        console.error(
          `[reconcile] Reconciliation #${job.id} (${job.issueIdentifier ?? job.issueId}, PR #${job.prNumber} in ${job.repo}) failed permanently after ${attempts} attempt(s); marking failed and giving up:`,
          err,
        );
      } else {
        console.error(
          `[reconcile] Error processing reconciliation #${job.id} (attempt ${attempts}/${MAX_RECONCILIATION_ATTEMPTS}, left pending):`,
          err,
        );
      }
    }
  }

  // The poll tick is also the capture's clock: on every call, send the oldest rows that are
  // not captured under the current rule. A refused send or a throw stops this tick's drain;
  // the row keeps its marker and a later tick tries again.
  if (deps.captureMerge) {
    const now = deps.now ? deps.now() : Date.now();
    try {
      for (const row of mergesToCapture(5, now)) {
        if (!(await deps.captureMerge({ ...row, sentAt: now }))) break;
        markCaptureSent(row.repo, row.prNumber, now);
      }
    } catch (err) {
      console.error("[merge-capture] Failed to send merge captures:", err);
    }
  }
}
