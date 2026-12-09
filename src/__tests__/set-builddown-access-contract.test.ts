import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type * as restate from "@restatedev/restate-sdk";
import { beforeEach, expect, it } from "vitest";
import { z } from "zod";
import { SetBuilddownAccessArgsSchema } from "../restate/tools.js";
import { testDb } from "./helpers/test-db.js";
import { checkExchange, recordExchange } from "./contract-recorder.js";

const DIR = new URL("../../docs/contracts/set_builddown_access/", import.meta.url);
let tools: typeof import("../restate/tools.js");
let access: typeof import("../access-entries.js");
beforeEach(async () => {
  ({ tools, access } = (await testDb({ modules: {
    tools: () => import("../restate/tools.js"), access: () => import("../access-entries.js"),
  } })).modules);
});

it.each([["off", false], ["on", true]] as const)("records %s and applies it idempotently", async (scenario, on) => {
  access.setBuilddownAccess("u-9", !on);
  for (let i = 0; i < 2; i++) {
    const recorded = await recordExchange("set_builddown_access", { args: { subject: "u-9", on } }, { scope: "orchestrator:access" });
    expect(recorded.response.body.isError).toBeFalsy();
    expect(JSON.parse(recorded.response.body.content[0].text)).toEqual({ status: "saved" });
    expect(access.isBuilddownAccessOff({ provider: "builddown", sub: "u-9" })).toBe(!on);
    checkExchange("set_builddown_access", scenario, recorded);
  }
});

it("records forbidden", async () => {
  const recorded = await recordExchange("set_builddown_access", { args: { subject: "u-9", on: false } }, { scope: "orchestrator:read" });
  expect(recorded.response.body.isError).toBe(true);
  expect(recorded.response.body.content[0].text).toBe("forbidden: set_builddown_access requires the access grant");
  expect(access.isBuilddownAccessOff({ provider: "builddown", sub: "u-9" })).toBe(false);
  checkExchange("set_builddown_access", "forbidden", recorded);
});

it("records invalid-args", async () => {
  const recorded = await recordExchange("set_builddown_access", { args: { subject: "", on: false } }, { scope: "orchestrator:access" });
  expect(recorded.response.body.isError).toBe(true);
  expect(recorded.response.body.content[0].text).toContain("Failed to deserialize input");
  checkExchange("set_builddown_access", "invalid-args", recorded);
});

it("records the argument schema", () => {
  const text = `${JSON.stringify(z.toJSONSchema(SetBuilddownAccessArgsSchema), null, 2)}\n`;
  if (process.env.UPDATE_CONTRACT_FIXTURES === "1") {
    mkdirSync(DIR, { recursive: true });
    writeFileSync(new URL("args.schema.json", DIR), text);
  } else expect(readFileSync(new URL("args.schema.json", DIR), "utf8")).toBe(text);
});

it.each([
  { subject: "", on: true }, { subject: "x".repeat(256), on: true },
  { subject: "u-9", on: "true" }, { subject: "u-9", on: true, extra: true },
])("refuses strict invalid args %j", async args => {
  const recorded = await recordExchange("set_builddown_access", { args }, { scope: "orchestrator:access" });
  expect(recorded.response.body.isError).toBe(true);
});

it("accepts subject length boundaries", async () => {
  for (const subject of ["x", "x".repeat(255)]) {
    const recorded = await recordExchange("set_builddown_access", { args: { subject, on: false } }, { scope: "orchestrator:access" });
    expect(recorded.response.body.isError).toBeFalsy();
    expect(access.isBuilddownAccessOff({ provider: "builddown", sub: subject })).toBe(true);
  }
});

it("refuses human admin/user and every unrelated grant before saving", async () => {
  const ctx = { request: () => ({ target: { handler: "set_builddown_access" } }), run: () => { throw new Error("must not save"); } } as unknown as restate.Context;
  const callers = [
    ...(["admin", "user"] as const).map(role => ({ kind: "human" as const, email: "person@example.com", role, grants: [] })),
    ...(["deploy", "projects", "secrets", "webhooks"] as const).map(grant => ({ kind: "service" as const, email: null, role: "user" as const, grants: [grant] })),
  ];
  for (const caller of callers) {
    const result = await tools.setBuilddownAccessTool(ctx, { caller, args: { subject: "u-9", on: false } });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("forbidden: set_builddown_access requires the access grant");
  }
});
