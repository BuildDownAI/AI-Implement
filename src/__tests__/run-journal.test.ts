import { expect, it } from "vitest";
import { readRunCalls } from "../restate/run-journal.js";
import { fakeFetch } from "./helpers/fake-fetch.js";

it("quotes query values, selects only metadata, bounds other calls and per-run commands", async () => {
  const rows = [
    { id: "run'1", target: "workflow/key/run", target_handler_name: "run", status: "completed", completion_result: "failure", completion_failure: "terminal".repeat(500), last_failure: "old" },
    ...Array.from({ length: 202 }, (_, i) => ({ id: `call-${i}`, target: `workflow/key/handler-${i}`, target_handler_name: "handler", status: "completed" })),
    { id: "run2", target: "Runner_key/run", target_handler_name: "run", status: "running", retry_count: 2, last_failure: "retry", last_failure_related_command_name: "launch" },
  ];
  const entries = [
    ...Array.from({ length: 202 }, (_, i) => ({ id: "run'1", index: i, entry_type: "Command: Run", name: i === 201 ? "" : `command-${i}`, appended_at: "2026-12-08" })),
    { id: "run2", index: 0, entry_type: "Command: Call", name: "" },
  ];
  const fake = fakeFetch({ "POST /query": [{ json: { rows } }, { json: { rows: entries } }] });
  const calls = await readRunCalls({ service: "workflow'", key: "key'" }, { fetchImpl: fake.fetch, adminBaseUrl: "http://admin" });
  expect(calls).toHaveLength(202);
  expect(calls.every(call => !("lastFailureAt" in call))).toBe(true);
  expect(calls[0]).toMatchObject({ id: "run'1", createdAt: null, modifiedAt: null, completedAt: null, result: "failure", retryCount: 0,
    lastFailure: "terminal".repeat(500).slice(0, 2000), lastFailureCommand: null });
  expect(calls[1].id).toBe("call-2");
  expect(calls[1]).not.toHaveProperty("journal");
  expect(calls[0].journal).toHaveLength(200);
  expect(calls[0].journal?.[0]).toEqual({ index: 2, type: "Run", name: "command-2", at: "2026-12-08" });
  expect(calls[0].journal?.[199].name).toBeNull();
  expect(calls.at(-1)).toMatchObject({ retryCount: 2, lastFailure: "retry", lastFailureCommand: "launch", journal: [{ index: 0, type: "Call", name: null, at: null }] });
  const queries = fake.calls.map(call => JSON.parse(call.body).query as string);
  expect(queries[0]).toContain("target_service_name = 'workflow''' AND target_service_key = 'key'''");
  expect(queries[0]).toContain("target_service_name = 'Runner_key'''");
  expect(queries[0]).toContain("target_handler_name != 'status'");
  expect(queries[0]).toContain("ORDER BY created_at ASC");
  expect(queries[1]).toContain("'run''1', 'run2'");
  expect(queries[1]).toContain("entry_type LIKE 'Command%'");
  expect(queries[1]).toContain("ORDER BY index ASC");
  for (const query of queries) expect(query).not.toMatch(/\*|\b(raw|entry_json|entry_lite_json|state)\b/);
});

it.each([{ rows: [] }, { rows: [{ id: "call", target: "workflow/key/fail", status: "backing-off", target_handler_name: "fail" }] }])(
  "skips the journal query without a run id (%j)", async ({ rows }) => {
    const fake = fakeFetch({ "POST /query": { json: { rows } } });
    const calls = await readRunCalls({ service: "workflow", key: "key" }, { fetchImpl: fake.fetch, adminBaseUrl: "http://admin" });
    expect(calls).toHaveLength(rows.length);
    expect(fake.calls).toHaveLength(1);
  },
);
