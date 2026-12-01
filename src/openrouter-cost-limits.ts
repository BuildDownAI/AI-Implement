// Shared by the checker and ingress client so the transport covers the full batch.
export const OPENROUTER_COST_MAX_IDS = 200;
export const OPENROUTER_COST_REQUEST_TIMEOUT_MS = 10_000;
// Invocations run sequentially; the worst case is one timed-out ID per invocation.
// Allow another minute for ingress, credential resolution, and result serialization.
export const OPENROUTER_COST_TOOL_TIMEOUT_MS =
  OPENROUTER_COST_MAX_IDS * OPENROUTER_COST_REQUEST_TIMEOUT_MS + 60_000;
