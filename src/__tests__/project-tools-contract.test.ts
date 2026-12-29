// The recorded exchanges of the project tools the control plane calls (AII-2576): each
// docs/contracts/<tool>/<scenario>.json holds one `{ request, status, response }` made through
// the real route as the control-plane `service` caller — the request body, the HTTP status, and
// the exact response body the route returns (the MCP envelope included). The control plane
// copies these files, so a change to an answer must change them on purpose:
// regenerate with UPDATE_CONTRACT_FIXTURES=1 npx vitest run src/__tests__/project-tools-contract.test.ts
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { addProjectArgsSchema, CreateIssueArgsSchema, GetIssueDispatchStatusArgsSchema, ListProjectsArgsSchema, UpdateProjectSettingsArgsSchema } from "../restate/tools.js";
import { AddProjectAnswerSchema, CreateIssueAnswerSchema, IssueDispatchStatusAnswerSchema, ListProjectsAnswerSchema, UpdateProjectSettingsAnswerSchema } from "../project-tool-answers.js";
import { ModelSetupRefusalSchema } from "../model-setup-answers.js";
import { makeAppendLogEntry, makeMapping } from "./helpers/builders.js";
import { testDb } from "./helpers/test-db.js";
import { checkExchange, recordExchange, type Exchange } from "./contract-recorder.js";

const ARG_SCHEMAS = {
  add_project: addProjectArgsSchema,
  create_issue: CreateIssueArgsSchema,
  get_issue_dispatch_status: GetIssueDispatchStatusArgsSchema,
  list_projects: ListProjectsArgsSchema,
  update_project_settings: UpdateProjectSettingsArgsSchema,
} as const;

let config: typeof import("../config.js");
let queue: typeof import("../workflow-sync-queue.js");

beforeEach(async () => {
  const loaded = await testDb({ modules: { config: () => import("../config.js") } });
  config = loaded.modules.config;
  // upsertMappingAction starts the sync without awaiting it; an unmocked sync would make a
  // network call. The spy is installed on the module instance admin.ts imports.
  queue = await import("../workflow-sync-queue.js");
  vi.spyOn(queue, "runWorkflowSync").mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function expectAnswer(recorded: Exchange, schema: z.ZodType): Record<string, unknown> {
  const value = recorded.response.body.structuredContent;
  expect(value, "the answer carries structuredContent").toBeDefined();
  const parsed = schema.safeParse(value);
  expect(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues)).toBe(true);
  return value!;
}

/** A structured refusal. Unlike the model setup helper this does not demand `isError`: a save's 400 is not one. */
function expectStructuredRefusal(recorded: Exchange, status: number, error: string): void {
  expect(expectAnswer(recorded, ModelSetupRefusalSchema)).toEqual({ refused: { status, error } });
}

describe("published argument schemas", () => {
  for (const [tool, schema] of Object.entries(ARG_SCHEMAS)) {
    it(`records ${tool}'s argument schema`, () => {
      const dir = new URL(`../../docs/contracts/${tool}/`, import.meta.url);
      const file = new URL("args.schema.json", dir);
      const text = `${JSON.stringify(z.toJSONSchema(schema), null, 2)}\n`;
      if (process.env.UPDATE_CONTRACT_FIXTURES === "1") {
        mkdirSync(dir, { recursive: true });
        writeFileSync(file, text);
      }
      expect(readFileSync(file, "utf8")).toBe(text);
    });
  }
});

describe("regenerate hints", () => {
  // A missing scenario forces checkExchange to throw its hint; the hint must name this file.
  const absent: Exchange = {
    request: { method: "POST", path: "/api/tools/x", body: { args: {} } },
    response: { status: 200, body: { content: [{ type: "text", text: "" }] } },
  };
  it.each(["add_project", "create_issue", "get_issue_dispatch_status", "list_projects", "update_project_settings"])("names this contract test for %s", (tool) => {
    if (process.env.UPDATE_CONTRACT_FIXTURES === "1") return;
    expect(() => checkExchange(tool, "missing-scenario-for-hint", absent)).toThrow(
      "src/__tests__/project-tools-contract.test.ts",
    );
  });
});

describe("add_project", () => {
  const created = { teamKey: "NEWPROJ", owner: "BuildDownAI", repo: "new-fixture", defaultBranch: "main" };

  it("records a created project's five fields", async () => {
    const recorded = await recordExchange("add_project", { args: created }, { scope: "orchestrator:projects" });
    expect(recorded.response.body.isError).toBeUndefined();
    const answer = expectAnswer(recorded, AddProjectAnswerSchema);
    // Exactly the five fields: the body's extraEnv must not leave through the answer.
    expect(Object.keys(answer)).toEqual(["teamKey", "owner", "repo", "defaultBranch", "syncJobId"]);
    expect(answer).toEqual({ ...created, syncJobId: 1 });
    // The text is unchanged: the whole upsert result, pretty-printed.
    const text = JSON.parse(recorded.response.body.content[0].text) as { status: number; body: Record<string, unknown> };
    expect(text.status).toBe(202);
    expect(text.body).toMatchObject({ ...created, syncJobId: 1 });
    checkExchange("add_project", "ok", recorded);
  });

  it("records a save's own 400 without isError", async () => {
    const recorded = await recordExchange("add_project", { args: { teamKey: "REFUSED" } }, { scope: "orchestrator:projects" });
    expect(recorded.response.body.isError).toBeUndefined();
    expect(JSON.parse(recorded.response.body.content[0].text)).toEqual({
      status: 400,
      body: { error: "GitHub Repository is required.", field: "owner" },
    });
    expectStructuredRefusal(recorded, 400, "GitHub Repository is required.");
    checkExchange("add_project", "refused", recorded);
  });

  it("records an existing project as refused", async () => {
    config.upsertMapping("EXISTSPROJ", makeMapping({ owner: "BuildDownAI", repo: "exists-fixture" }));
    const recorded = await recordExchange("add_project", { args: { teamKey: "EXISTSPROJ" } }, { scope: "orchestrator:projects" });
    expect(recorded.response.body.isError).toBe(true);
    expect(recorded.response.body.content[0].text).toBe(
      "project-exists: EXISTSPROJ. Use update_project_settings to change it.",
    );
    expectStructuredRefusal(recorded, 409, "project-exists");
    checkExchange("add_project", "project-exists", recorded);
  });

  it("records an argument the ingress refuses", async () => {
    const recorded = await recordExchange("add_project", { args: { teamKey: 7 } }, { scope: "orchestrator:projects" });
    expect(recorded.response.status).toBe(200);
    expect(recorded.response.body.isError).toBe(true);
    expect(recorded.response.body.content[0].text).toMatch(/^400 /);
    expect(recorded.response.body.structuredContent).toBeUndefined();
    checkExchange("add_project", "invalid-args", recorded);
  });

  it("records a read-scoped token as forbidden", async () => {
    const recorded = await recordExchange("add_project", { args: created }, { scope: "orchestrator:read" });
    expect(recorded.response.body).toEqual({
      isError: true,
      content: [{ type: "text", text: "forbidden: add_project requires the admin role" }],
    });
    checkExchange("add_project", "read-scope-refused", recorded);
  });

  it("records a service caller's extraEnv as refused before the save", async () => {
    // The recording holds its own request, so the value is obviously harmless.
    const recorded = await recordExchange("add_project", {
      args: { ...created, teamKey: "ENVREFUSED", extraEnv: { HARMLESS: "recorded-not-a-secret" } },
    }, { scope: "orchestrator:projects" });
    expect(recorded.response.body.isError).toBe(true);
    expect(recorded.response.body.content[0].text).toBe("extra-env-not-allowed");
    expectStructuredRefusal(recorded, 400, "extra-env-not-allowed");
    expect(config.getMappings().ENVREFUSED).toBeUndefined();
    expect(queue.getWorkflowSyncByTeam("ENVREFUSED")).toBeNull();
    checkExchange("add_project", "extra-env-refused", recorded);
  });
});

describe("update_project_settings", () => {
  // The control plane replays this request as the reviewers call of the BuildDown baseline.
  const reviewers = [
    { id: "gap-analysis", gates: true },
    { id: "code-review", gates: true },
    { id: "review-check", gates: true },
  ];
  const request = { args: { teamKey: "BASE", settings: { reviewers } } };

  const seed = () => config.upsertMapping("BASE", makeMapping({ owner: "BuildDownAI", repo: "base-fixture" }));

  it("records a projects token setting the reviewers of an existing project", async () => {
    seed();
    const recorded = await recordExchange("update_project_settings", request, { scope: "orchestrator:projects" });
    expect(recorded.response.body.isError).toBeUndefined();
    const answer = expectAnswer(recorded, UpdateProjectSettingsAnswerSchema);
    expect(answer).toEqual({ teamKey: "BASE", dryRun: false, changed: { reviewers: { from: null, to: reviewers } } });
    expect(recorded.response.body.content[0].text).toBe(JSON.stringify(answer));
    expect(config.getMappings().BASE.reviewers).toEqual(reviewers);
    checkExchange("update_project_settings", "ok", recorded);
  });

  it("answers a repeated call with an empty change set", async () => {
    seed();
    await recordExchange("update_project_settings", request, { scope: "orchestrator:projects" });
    const repeated = await recordExchange("update_project_settings", request, { scope: "orchestrator:projects" });
    expect(repeated.response.body.isError).toBeUndefined();
    expect(expectAnswer(repeated, UpdateProjectSettingsAnswerSchema)).toEqual({ teamKey: "BASE", dryRun: false, changed: {} });
  });

  it("records an unknown project as refused", async () => {
    const recorded = await recordExchange("update_project_settings", {
      args: { ...request.args, teamKey: "ABSENT" },
    }, { scope: "orchestrator:projects" });
    expect(recorded.response.body.isError).toBe(true);
    expect(recorded.response.body.content[0].text).toBe("mapping-not-found");
    expectStructuredRefusal(recorded, 404, "mapping-not-found");
    checkExchange("update_project_settings", "mapping-not-found", recorded);
  });

  it("records an unknown setting the ingress refuses", async () => {
    const recorded = await recordExchange("update_project_settings", {
      args: { teamKey: "BASE", settings: { notASetting: true } },
    }, { scope: "orchestrator:projects" });
    expect(recorded.response.status).toBe(200);
    expect(recorded.response.body.isError).toBe(true);
    expect(recorded.response.body.content[0].text).toMatch(/^400 /);
    expect(recorded.response.body.structuredContent).toBeUndefined();
    checkExchange("update_project_settings", "invalid-args", recorded);
  });

  it("records a read-scoped token as forbidden, with the row unchanged", async () => {
    seed();
    const before = config.getMappings().BASE;
    const recorded = await recordExchange("update_project_settings", request, { scope: "orchestrator:read" });
    expect(recorded.response.body).toEqual({
      isError: true,
      content: [{ type: "text", text: "forbidden: update_project_settings requires the admin role" }],
    });
    expect(config.getMappings().BASE).toEqual(before);
    checkExchange("update_project_settings", "read-scope-refused", recorded);
  });
});

describe("create_issue", () => {
  const created = { identifier: "CREATETEAM-1", url: "https://linear.app/issue/CREATETEAM-1" };
  const args = { teamKey: "CREATETEAM", title: "Create one issue", body: "Body text." };

  /** Configure the Linear app auth on the module instance recordExchange's fresh imports read. */
  async function configureLinear(): Promise<void> {
    const auth = await import("../linear-app-auth.js");
    auth.configureLinearAuth("client-id", "client-secret");
    auth.__setLinearTokenForTest("test-token");
  }

  it("records a created issue's identifier and url", async () => {
    config.upsertMapping("CREATETEAM", makeMapping({
      teamKey: "CREATETEAM", owner: "BuildDownAI", repo: "create-issue-fixture",
      ticketingProvider: "linear", ticketingConfig: { kind: "linear" },
    }));
    await configureLinear();
    // Keep the recorded url independent of the machine's workspace URL.
    vi.stubEnv("LINEAR_WORKSPACE_URL", undefined);
    const recorded = await recordExchange("create_issue", { args }, {
      scope: "orchestrator:projects",
      routes: {
        "POST /graphql": [
          { json: { data: { teams: { nodes: [{ id: "team-create", key: "CREATETEAM" }] } } } },
          { json: { data: { issueLabels: { nodes: [{ id: "label-pickup", name: "AI-Implement", team: null }] } } } },
          { json: { data: { issueCreate: { success: true, issue: { id: "issue-uuid", identifier: "CREATETEAM-1" } } } } },
        ],
      },
    });
    expect(recorded.response.body.isError).toBeUndefined();
    const answer = expectAnswer(recorded, CreateIssueAnswerSchema);
    expect(Object.keys(answer)).toEqual(["identifier", "url"]);
    expect(answer).toEqual(created);
    expect(recorded.response.body.content[0].text).toBe(JSON.stringify(created));
    checkExchange("create_issue", "ok", recorded);
  });

  it("records a wrong-case pickup label as refused, with no mutation route", async () => {
    config.upsertMapping("CREATETEAM", makeMapping({
      teamKey: "CREATETEAM", owner: "BuildDownAI", repo: "create-issue-fixture",
      ticketingProvider: "linear", ticketingConfig: { kind: "linear" },
    }));
    await configureLinear();
    const recorded = await recordExchange("create_issue", { args }, {
      scope: "orchestrator:projects",
      routes: {
        "POST /graphql": [
          { json: { data: { teams: { nodes: [{ id: "team-create", key: "CREATETEAM" }] } } } },
          { json: { data: { issueLabels: { nodes: [{ id: "label-pickup", name: "ai-implement", team: null }] } } } },
        ],
      },
    });
    expect(recorded.response.body.isError).toBe(true);
    expect(recorded.response.body.content[0].text).toMatch(/^pickup-label-case-mismatch: .*"ai-implement".*"AI-Implement"/);
    expectStructuredRefusal(recorded, 409, "pickup-label-case-mismatch");
    checkExchange("create_issue", "pickup-label-case-mismatch", recorded);
  });

  it("records a refused label creation, with no issue mutation route", async () => {
    config.upsertMapping("CREATETEAM", makeMapping({
      teamKey: "CREATETEAM", owner: "BuildDownAI", repo: "create-issue-fixture",
      ticketingProvider: "linear", ticketingConfig: { kind: "linear" },
    }));
    await configureLinear();
    const recorded = await recordExchange("create_issue", { args }, {
      scope: "orchestrator:projects",
      routes: {
        "POST /graphql": [
          { json: { data: { teams: { nodes: [{ id: "team-create", key: "CREATETEAM" }] } } } },
          { json: { data: { issueLabels: { nodes: [] } } } },
          { json: { errors: [{ message: "not allowed to take action" }] } },
        ],
      },
    });
    expect(recorded.response.status).toBe(200);
    expect(recorded.response.body.isError).toBe(true);
    expect(recorded.response.body.content[0].text).toBe('label-write-refused: Linear refused to create label "AI-Implement" on team CREATETEAM: not allowed to take action A possible cause: the Linear app is not a member of the team. Add the app to the team\'s members in Linear, then call again with a new Idempotency-Key. No issue was created.');
    expectStructuredRefusal(recorded, 409, "label-write-refused");
    checkExchange("create_issue", "label-write-refused", recorded);
  });

  it("records an unknown project as refused, with no Linear route", async () => {
    const recorded = await recordExchange("create_issue", { args: { ...args, teamKey: "ABSENT" } }, {
      scope: "orchestrator:projects",
    });
    expect(recorded.response.body.isError).toBe(true);
    expect(recorded.response.body.content[0].text).toBe("mapping-not-found");
    expectStructuredRefusal(recorded, 404, "mapping-not-found");
    checkExchange("create_issue", "mapping-not-found", recorded);
  });

  it("records a Jira project as refused, with no Linear route", async () => {
    config.upsertMapping("JIRAPROJ", makeMapping({
      ticketingProvider: "jira",
      ticketingConfig: { kind: "jira", jql: "project = JIRAPROJ", repoFieldValue: null },
    }));
    const recorded = await recordExchange("create_issue", { args: { ...args, teamKey: "JIRAPROJ" } }, {
      scope: "orchestrator:projects",
    });
    expect(recorded.response.body.isError).toBe(true);
    expect(recorded.response.body.content[0].text).toBe("tracker-not-supported");
    expectStructuredRefusal(recorded, 400, "tracker-not-supported");
    checkExchange("create_issue", "tracker-not-supported", recorded);
  });

  it("records an extra argument the ingress refuses", async () => {
    const recorded = await recordExchange("create_issue", { args: { ...args, extra: true } }, {
      scope: "orchestrator:projects",
    });
    expect(recorded.response.status).toBe(200);
    expect(recorded.response.body.isError).toBe(true);
    expect(recorded.response.body.content[0].text).toMatch(/^400 /);
    expect(recorded.response.body.structuredContent).toBeUndefined();
    checkExchange("create_issue", "invalid-args", recorded);
  });

  it("records a read-scoped token as forbidden", async () => {
    const recorded = await recordExchange("create_issue", { args }, { scope: "orchestrator:read" });
    expect(recorded.response.body).toEqual({
      isError: true,
      content: [{ type: "text", text: "forbidden: create_issue requires the admin role" }],
    });
    checkExchange("create_issue", "read-scope-refused", recorded);
  });
});

describe("list_projects", () => {
  it("records two projects, hiding a secret-looking extraEnv", async () => {
    config.upsertMapping("LIST-A", makeMapping({
      owner: "BuildDownAI", repo: "skills", extraEnv: { SUPER_SECRET: "leak-me" },
    }));
    config.upsertMapping("LIST-B", makeMapping({
      owner: "BuildDownAI", repo: "ai-implement", defaultBranch: "trunk", executionMode: "fly-machines", paused: true,
    }));
    const recorded = await recordExchange("list_projects", { args: {} }, { scope: "orchestrator:read" });
    expect(recorded.response.body.isError).toBeUndefined();
    const answer = expectAnswer(recorded, ListProjectsAnswerSchema);
    const text = JSON.parse(recorded.response.body.content[0].text) as unknown;
    expect(answer.projects).toEqual(text);
    expect(JSON.stringify(recorded)).not.toContain("leak-me");
    checkExchange("list_projects", "ok", recorded);
  });

  it("records an empty list", async () => {
    const recorded = await recordExchange("list_projects", { args: {} }, { scope: "orchestrator:read" });
    expect(expectAnswer(recorded, ListProjectsAnswerSchema)).toEqual({ projects: [] });
    expect(recorded.response.body.content[0].text).toBe("[]");
    checkExchange("list_projects", "empty", recorded);
  });
});

describe("get_issue_dispatch_status", () => {
  // A fixed time keeps each recorded file equal on every run.
  const DISPATCHED_AT = 1_700_000_000_000;
  // The handler reads the setup-check run through a Restate object; a null run is the "never checked" case.
  const objectClient = () => ({ get: async () => null });

  /** The structured fields, taken by name from the text answer, as the control plane reads them. */
  function structuredFromText(text: Record<string, unknown>): Record<string, unknown> {
    const rows = text.recentDispatches as Array<Record<string, unknown>>;
    return {
      identifier: text.identifier,
      inFlight: text.inFlight,
      recentDispatches: rows.map((dispatch) => ({
        dispatchedAt: dispatch.dispatchedAt,
        phase: dispatch.phase,
        status: dispatch.status,
        conclusion: dispatch.conclusion,
        prUrl: dispatch.prUrl,
        failureMessage: dispatch.failureMessage,
      })),
    };
  }

  it("records a finished dispatch with its pull request", async () => {
    const log = await import("../log.js");
    const prUrl = "https://github.com/BuildDownAI/AI-Implement/pull/42";
    const id = log.appendLog(makeAppendLogEntry({ issueId: "issue-ok", issueIdentifier: "STATUS-OK", teamKey: "STATUS", dispatchedAt: DISPATCHED_AT }));
    log.updateJobStatus(id, "completed", "success", prUrl);
    const recorded = await recordExchange("get_issue_dispatch_status", { args: { identifier: "STATUS-OK" } }, {
      scope: "orchestrator:read", objectClient,
    });
    expect(recorded.response.body.isError).toBeUndefined();
    const answer = expectAnswer(recorded, IssueDispatchStatusAnswerSchema);
    expect(Object.keys(answer)).toEqual(["identifier", "inFlight", "recentDispatches"]);
    expect(answer).toEqual({
      identifier: "STATUS-OK",
      inFlight: false,
      recentDispatches: [{
        dispatchedAt: DISPATCHED_AT,
        phase: "implementation",
        status: "completed",
        conclusion: "success",
        prUrl,
        failureMessage: null,
      }],
    });
    // The values equal the object the text holds.
    expect(answer).toEqual(structuredFromText(JSON.parse(recorded.response.body.content[0].text)));
    checkExchange("get_issue_dispatch_status", "ok", recorded);
  });

  it("records a running dispatch with no pull request as in flight", async () => {
    const log = await import("../log.js");
    log.appendLog(makeAppendLogEntry({
      issueId: "issue-in-flight", issueIdentifier: "STATUS-RUN", teamKey: "STATUS", status: "running", dispatchedAt: DISPATCHED_AT,
    }));
    const recorded = await recordExchange("get_issue_dispatch_status", { args: { identifier: "STATUS-RUN" } }, {
      scope: "orchestrator:read", objectClient,
    });
    expect(recorded.response.body.isError).toBeUndefined();
    const answer = expectAnswer(recorded, IssueDispatchStatusAnswerSchema);
    expect(answer.inFlight).toBe(true);
    expect(answer.recentDispatches).toEqual([{
      dispatchedAt: DISPATCHED_AT,
      phase: "implementation",
      status: "running",
      conclusion: null,
      prUrl: null,
      failureMessage: null,
    }]);
    expect(answer).toEqual(structuredFromText(JSON.parse(recorded.response.body.content[0].text)));
    checkExchange("get_issue_dispatch_status", "in-flight", recorded);
  });

  it("records an unknown identifier as an empty answer", async () => {
    const recorded = await recordExchange("get_issue_dispatch_status", { args: { identifier: "STATUS-NONE" } }, {
      scope: "orchestrator:read", objectClient,
    });
    expect(recorded.response.body.isError).toBeUndefined();
    expect(expectAnswer(recorded, IssueDispatchStatusAnswerSchema)).toEqual({
      identifier: "STATUS-NONE",
      inFlight: false,
      recentDispatches: [],
    });
    checkExchange("get_issue_dispatch_status", "unknown", recorded);
  });

  it("records a missing identifier as a plain refusal", async () => {
    const recorded = await recordExchange("get_issue_dispatch_status", { args: {} }, {
      scope: "orchestrator:read", objectClient,
    });
    expect(recorded.response.body.isError).toBeUndefined();
    expect(JSON.parse(recorded.response.body.content[0].text)).toEqual({
      error: "identifier is required and must be a non-empty string",
    });
    expectStructuredRefusal(recorded, 400, "identifier is required and must be a non-empty string");
    checkExchange("get_issue_dispatch_status", "missing-identifier", recorded);
  });
});
