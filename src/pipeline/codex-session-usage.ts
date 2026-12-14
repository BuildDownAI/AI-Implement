import type { RunTelemetry } from "./types.js";

type Row = [number, number, number, number];

/** Parse child-owned JSONL without retaining or exposing its text.
 * Missing ordinals keep their file positions; numbered records sort in the numbered slots.
 */
export function parseCodexSessionUsage(files: readonly string[]): RunTelemetry["requestUsage"] {
  const rows: Row[] = [];
  const seen = new Set<string>();
  try {
    for (const file of files) {
      const records: { ordinal?: number; id?: string; row: Row }[] = [];
      for (const line of file.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const record = JSON.parse(line);
        if (record?.type !== "token_usage_record") continue;
        const usage = record.payload?.usage;
        const values = [usage?.input_tokens, usage?.cached_input_tokens === undefined ? 0 : usage.cached_input_tokens, usage?.cache_write_input_tokens === undefined ? 0 : usage.cache_write_input_tokens, usage?.output_tokens];
        if (!values.every(value => typeof value === "number" && Number.isSafeInteger(value) && value >= 0)) return null;
        records.push({
          ordinal: typeof record.ordinal === "number" && Number.isFinite(record.ordinal) ? record.ordinal : undefined,
          id: typeof record.payload?.response_id === "string" && record.payload.response_id.trim() ? record.payload.response_id : undefined,
          row: values as Row,
        });
      }
      const numbered = records.filter(record => record.ordinal !== undefined).sort((a, b) => a.ordinal! - b.ordinal!);
      let index = 0;
      for (const original of records) {
        const record = original.ordinal === undefined ? original : numbered[index++];
        if (record.id && seen.has(record.id)) continue;
        if (record.id) seen.add(record.id);
        rows.push(record.row);
      }
    }
  } catch {
    return null;
  }
  return rows.length ? rows : null;
}
