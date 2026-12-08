import { RESTATE_ADMIN_BASE_URL } from "./server.js";

export interface RunCall {
  id: string; target: string; status: string;
  createdAt: string | null; modifiedAt: string | null; completedAt: string | null;
  result: string | null;
  retryCount: number;
  lastFailure: string | null;
  lastFailureCommand: string | null;
  journal?: Array<{ index: number; type: string; name: string | null; at: string | null }>;
}

/** Read metadata only: stored command results and invocation inputs must never be selected. */
export async function readRunCalls(
  ref: { service: string; key: string },
  deps: { fetchImpl?: typeof fetch; adminBaseUrl?: string } = {},
): Promise<RunCall[]> {
  // endpoint imports tools, which imports this reader. Defer to avoid a boot cycle.
  const { runIntrospectionQuery, sqlQuote } = await import("./endpoint.js");
  const query = (sql: string) => runIntrospectionQuery(deps.fetchImpl ?? fetch, deps.adminBaseUrl ?? RESTATE_ADMIN_BASE_URL, sql);
  const rows = await query(`SELECT id, target, target_handler_name, status, created_at, modified_at, completed_at,
    completion_result, retry_count, completion_failure, last_failure, last_failure_related_command_name
    FROM sys_invocation WHERE ((target_service_name = '${sqlQuote(ref.service)}' AND target_service_key = '${sqlQuote(ref.key)}')
    OR target_service_name = '${sqlQuote(`Runner_${ref.key}`)}') AND target_handler_name != '${sqlQuote("status")}' ORDER BY created_at ASC`);
  const otherIds = new Set(rows.filter(row => row.target_handler_name !== "run").slice(-200).map(row => row.id));
  const selected = rows.filter(row => row.target_handler_name === "run" || otherIds.has(row.id));
  const text = (value: unknown): string | null => value == null ? null : String(value);
  const calls: RunCall[] = selected.map(row => ({
    id: String(row.id), target: String(row.target), status: String(row.status),
    createdAt: text(row.created_at), modifiedAt: text(row.modified_at), completedAt: text(row.completed_at),
    result: text(row.completion_result), retryCount: Number(row.retry_count ?? 0),
    lastFailure: text(row.completion_failure ?? row.last_failure)?.slice(0, 2000) ?? null,
    lastFailureCommand: text(row.last_failure_related_command_name),
    ...(row.target_handler_name === "run" ? { journal: [] } : {}),
  }));
  const runs = calls.filter(call => call.journal !== undefined);
  if (runs.length) {
    const entries = await query(`SELECT id, index, entry_type, name, appended_at FROM sys_journal
      WHERE id IN (${runs.map(call => `'${sqlQuote(call.id)}'`).join(", ")}) AND entry_type LIKE '${sqlQuote("Command%")}' ORDER BY index ASC`);
    for (const call of runs) {
      call.journal = entries.filter(row => row.id === call.id).slice(-200).map(row => ({
        index: Number(row.index), type: String(row.entry_type).replace(/^Command: /, ""),
        name: text(row.name) || null, at: text(row.appended_at),
      }));
    }
  }
  return calls;
}
