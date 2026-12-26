// The control plane copies these exchanges, recorded through the real POST route. Regenerate with:
// UPDATE_CONTRACT_FIXTURES=1 npx vitest run src/__tests__/fixed-tools-contract.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToolListAnswer } from "../mcp-tool-list.js";
import { testDb } from "./helpers/test-db.js";
import { checkExchange, recordExchange } from "./contract-recorder.js";

// A fixed catalogue, so the recorded list does not change with every tool description.
const DISCOVERY = {
  handlers: [
    {
      name: "get_runner_mode",
      documentation: "Returns the global runner mode.",
      metadata: { "mcp.type": "tool", "mcp.role": "user", "mcp.operation": "read" },
      input_json_schema: { properties: { args: { type: "object", properties: {} } } },
    },
    {
      name: "set_runner_mode",
      documentation: "Sets the global runner mode.",
      metadata: { "mcp.type": "tool", "mcp.role": "admin", "mcp.operation": "write" },
      input_json_schema: { properties: { args: { type: "object", properties: { mode: { type: "string" } }, required: ["mode"] } } },
    },
  ],
};

beforeEach(async () => {
  await testDb({ modules: { dedup: () => import("../dedup.js") } });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("recorded fixed-tool exchanges", () => {
  it("list_orchestrator_tools", async () => {
    const recorded = await recordExchange("list_orchestrator_tools", { args: {} }, {
      routes: { "GET /services/orchestratorTools": { json: DISCOVERY } },
    });
    expect(recorded.response.status).toBe(200);
    const { tools } = ToolListAnswer.parse(recorded.response.body.structuredContent);
    expect(tools.map((t) => t.name)).toEqual(["list_orchestrator_tools", "call_orchestrator_tool", "get_runner_mode"]);
    checkExchange("list_orchestrator_tools", "ok", recorded);
  });

  it("call_orchestrator_tool", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const recorded = await recordExchange("call_orchestrator_tool", { args: { name: "get_runner_mode", arguments: {} } }, {
      routes: { "GET /services/orchestratorTools": { json: DISCOVERY } },
    });
    expect(recorded.response.status).toBe(200);
    expect(recorded.response.body.isError).toBeFalsy();
    checkExchange("call_orchestrator_tool", "ok", recorded);
  });
});
