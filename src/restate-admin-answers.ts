// The answers the Restate admin-API client (`src/restate/admin-api.ts`) gives its callers.
// This module has no Restate import, so code outside `src/restate/` that is handed the client's
// functions, such as the add-on record, names their answers here rather than copying them.

export type RestateRegisterOutcome =
  | "registered-no-force"
  | "registered-drained-force"
  | "registered-allowed-force"
  | "declined-conflict"
  | "unreachable";

export interface RestateRegisterResult {
  outcome: RestateRegisterOutcome;
  detail?: string;
}

/** What a registration by force answers: registered, or Restate's message, or the error, when it was not. */
export type RestateForcedRegisterResult = { registered: true } | { registered: false; detail: string };

/** A deployment registered at an address under a path on this process's endpoint server. */
export interface RegisteredDeployment {
  id: string;
  /** Its address below the server's root, as `register()` takes it. */
  path: string;
}

/** What removing a deployment when no invocation is open on it answers: removed, or kept with how many are open, `null` when they could not be counted. */
export type IdleRemovalResult = { removed: true } | { removed: false; openInvocations: number | null };
