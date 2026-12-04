// Shared by the checker and ingress client so the transport covers the full batch.
export const OPENROUTER_COST_MAX_IDS = 200;
export const OPENROUTER_COST_REQUEST_TIMEOUT_MS = 10_000;
export const OPENROUTER_COST_POOL_SIZE = 4;
// One pool covers the dispatch, including single-ID invocations.
// Allow another minute for ingress, credential resolution, and result serialization.
export const OPENROUTER_COST_TOOL_TIMEOUT_MS =
  Math.ceil(OPENROUTER_COST_MAX_IDS / OPENROUTER_COST_POOL_SIZE) * OPENROUTER_COST_REQUEST_TIMEOUT_MS + 60_000;
