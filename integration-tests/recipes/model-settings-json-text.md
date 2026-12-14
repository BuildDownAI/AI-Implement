---
target: orchestrator
auth: admin MCP session
timeout_minutes: 10
---

# Model settings supplied as JSON text

After deployment, use an admin MCP client and a unique model id such as
`aii-2402-json-text-probe` that no project uses.

1. Read `get_model_settings({ backend: "fly-machines" })` and record the map;
   confirm the probe id is absent.
2. Call `set_model_settings` for that backend and probe model with
   `entry: "{\"contextTokens\":1000000}"`. Assert the answer and a read-back
   contain the original map plus the probe entry with numeric contextTokens.
   Save the same entry as an object and assert the same answer.
3. Try each entry string: `{`, `[]`, `1`, and `"text"`.
   Assert each returns the JSON 400 envelope explaining that JSON must
   represent an object or null, and read back the unchanged map after each call.
4. Save `entry: "{\"contextTokens\":0}"` and the equivalent object.
   Assert identical JSON 400 validation answers and unchanged read-back.
5. Save `entry: "null"`. Assert the answer and read-back equal the original
   map. Always remove the probe with object-null entry during cleanup if an
   earlier assertion fails.

The production operator step for AII-2402 is separate: read the
`fly-machines` entry for `moonshotai/kimi-k3.1-pro`, preserve its provider limit,
contextTokens and other fields, set `env.CLAUDE_CODE_EFFORT_LEVEL` to `"low"`,
save the complete entry as JSON text through MCP, and read the map back.
