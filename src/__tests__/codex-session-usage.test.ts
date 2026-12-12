import { describe, expect, it } from "vitest";
import { parseCodexSessionUsage } from "../pipeline/codex-session-usage.js";

const record = (input = 1005, extra = {}) => JSON.stringify({ type: "token_usage_record", payload: { usage: { input_tokens: input, cached_input_tokens: 100, cache_write_input_tokens: 0, output_tokens: 10 }, ...extra } });

describe("parseCodexSessionUsage", () => {
  it("returns four requests in ordinal order", () => {
    const lines = [4, 2, 1, 3].map(n => JSON.stringify({ ...JSON.parse(record(n === 1 ? 1005 : n)), ordinal: n }));
    expect(parseCodexSessionUsage([lines.join("\n")])).toEqual([[1005, 100, 0, 10], [2, 100, 0, 10], [3, 100, 0, 10], [4, 100, 0, 10]]);
  });
  it("parses the full rollout line from AII-2322 (Codex 0.159.2)", () => {
    const line = '{"timestamp":"2026-12-11T18:01:29.877Z","ordinal":12,"type":"token_usage_record","payload":{"thread_id":"01a26644-6bc8-75c1-9e20-85ea786815ba","turn_id":"01a26644-6bda-7503-8198-12785db51c64","session_id":"01a26644-6bc8-75c1-9e20-85ea786815ba","root_turn_id":"01a26644-6bda-7503-8198-12785db51c64","response_id":"resp_1","usage":{"input_tokens":1005,"cached_input_tokens":100,"cache_write_input_tokens":0,"output_tokens":10,"reasoning_output_tokens":1,"total_tokens":1015},"turn_token_usage":{"input_tokens":1005,"cached_input_tokens":100,"cache_write_input_tokens":0,"output_tokens":10,"reasoning_output_tokens":1,"total_tokens":1015},"thread_token_usage":{"input_tokens":1005,"cached_input_tokens":100,"cache_write_input_tokens":0,"output_tokens":10,"reasoning_output_tokens":1,"total_tokens":1015}}}';
    expect(parseCodexSessionUsage([line])).toEqual([[1005, 100, 0, 10]]);
  });
  it("preserves unnumbered slots and file order, defaults cache values, and counts id-less records", () => {
    const line = JSON.stringify({ type: "token_usage_record", payload: { usage: { input_tokens: 1, output_tokens: 2 } } });
    expect(parseCodexSessionUsage([line + '\n' + line])).toEqual([[1, 0, 0, 2], [1, 0, 0, 2]]);
    const numbered = (n: number) => JSON.stringify({ ...JSON.parse(record(n)), ordinal: n });
    expect(parseCodexSessionUsage([[numbered(3), record(9), numbered(1)].join('\n')])).toEqual([[1, 100, 0, 10], [9, 100, 0, 10], [3, 100, 0, 10]]);
  });
  it("deduplicates response ids across files", () => {
    expect(parseCodexSessionUsage([record(1, { response_id: "r" }), record(2, { response_id: "r" })])).toEqual([[1, 100, 0, 10]]);
  });
  it.each(["input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens"])("rejects invalid integers in %s", column => {
    for (const value of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      const usage = { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0, [column]: value };
      expect(parseCodexSessionUsage([record(0, { usage })])).toBeNull();
    }
    expect(parseCodexSessionUsage([record(0, { usage: { input_tokens: 0, output_tokens: 0 } })])).toEqual([[0, 0, 0, 0]]);
  });
  it.each(["bad json", '{}', record(1, { usage: {} }), record(1, { usage: { input_tokens: "1", output_tokens: 2 } }), record(1, { usage: { input_tokens: 1, output_tokens: 2, cached_input_tokens: "bad" } })])("rejects invalid or absent records: %s", text => {
    expect(parseCodexSessionUsage([text])).toBeNull();
  });
});
