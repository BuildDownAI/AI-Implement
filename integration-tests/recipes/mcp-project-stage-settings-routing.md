---
target: orchestrator
auth: admin
timeout_minutes: 5
---

# MCP project stage settings routing (AII-2197)

Manual: requires an allowlisted admin MCP session and an existing project key.

## Steps

1. Connect an MCP client to the testing orchestrator's `/mcp` using an allowlisted admin identity.
2. Run `tools/list` and confirm `get_project_stage_settings` is listed.
3. Send `tools/call` with `{"name":"get_project_stage_settings","arguments":{"teamKey":"<existing project key>"}}`.

## Asserts

- The call returns tool content containing the project's stage settings, without a JSON-RPC error or `Unknown tool` response.
- Repeat the call with `_meta: {"idempotencyKey":"invalid key!"}` in the call params; it still succeeds because this tool is a read.
