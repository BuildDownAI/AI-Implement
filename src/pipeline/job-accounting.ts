import type { InvocationRecordV1, OpenRouterGenerations } from "./types.js";

/**
 * Run-scoped accounting state for the one job a runner process executes: every model invocation the
 * stage executor made, and the commits the push and post-push-review steps published. `postRunnerResult` reads both, so
 * every terminal result path (success, failure, planning) reports them without threading parameters.
 */
let invocations: InvocationRecordV1[] = [];
let pushedCommits: string[] | null = null;
let timedOutInvocations: string[] = [];
let openrouterGenerations: OpenRouterGenerations[] = [];
let invocationListener: ((record: InvocationRecordV1) => void) | undefined;

export function recordInvocation(record: InvocationRecordV1): void {
  invocations.push(record);
  invocationListener?.(record);
}

/**
 * Observe each recorded invocation as it finishes. Serve mode installs one so the runner's
 * Restate handler can send it while the call is still live; every other entry leaves it unset.
 * The in-memory list stays the source for the final result. Returns a detach function.
 */
export function setInvocationListener(listener: ((record: InvocationRecordV1) => void) | undefined): () => void {
  invocationListener = listener;
  return () => {
    if (invocationListener === listener) invocationListener = undefined;
  };
}

export function collectedInvocations(): readonly InvocationRecordV1[] {
  return invocations;
}

/** `null` = the push step never reported (unknown); `[]` = it ran and pushed nothing. */
export function recordPushedCommits(shas: string[]): void {
  pushedCommits = shas;
}

/** Append a successfully pushed fix commit; an unknown initial list stays unknown. */
export function appendPushedCommit(sha: string): void {
  pushedCommits?.push(sha);
}

export function collectedPushedCommits(): readonly string[] | null {
  return pushedCommits;
}

/**
 * OpenRouter generation ids per invocation, in the order the stage executor recorded them (AII-2189).
 * A single invoke with no OpenRouter calls contributes no entry; only calls with a generation id are kept.
 */
export function recordOpenRouterGenerations(entry: OpenRouterGenerations): void {
  openrouterGenerations.push(entry);
}

export function collectedOpenRouterGenerations(): readonly OpenRouterGenerations[] {
  return openrouterGenerations;
}

/** Invocation ids whose recorded calls reached their time limit. */
export function recordTimedOutInvocation(invocationId: string): void {
  timedOutInvocations.push(invocationId);
}

export function collectedTimedOutInvocations(): readonly string[] {
  return timedOutInvocations;
}

export function resetJobAccounting(): void {
  invocations = [];
  timedOutInvocations = [];
  pushedCommits = null;
  openrouterGenerations = [];
}
