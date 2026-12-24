import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as OrchestratorSettingsModule from "../orchestrator-settings.js";
import type { LinearProvider as LinearProviderClass } from "../providers/linear.js";
import type { FakeFetch } from "./helpers/fake-fetch.js";
import { linearData, linearGraphql } from "./helpers/replies/linear.js";
import { makeMapping } from "./helpers/builders.js";
import { testDb } from "./helpers/test-db.js";

// AII-694: the Linear provider reads its pickup label from the settings table
// (default "AI-Implement") instead of a hardcoded module constant. This suite
// exercises the provider/settings integration end-to-end with a faked Linear API,
// the same pattern src/__tests__/providers/linear.test.ts uses.

let settings: typeof OrchestratorSettingsModule;
let LinearProvider: typeof LinearProviderClass;
let fake: FakeFetch;

// Each GraphQL response in order, one per request; a request past the last fails the test.
function linearAnswers(...data: unknown[]): void {
  fake = linearGraphql(...data.map(linearData)).install();
}

beforeEach(async () => {
  const { modules } = await testDb({
    modules: {
      config: () => import("../config.js"),
      settings: () => import("../orchestrator-settings.js"),
      linearAuth: () => import("../linear-app-auth.js"),
      linear: () => import("../providers/linear.js"),
    },
  });
  modules.config.upsertMapping("ENG", makeMapping());
  settings = modules.settings;
  ({ LinearProvider } = modules.linear);
  modules.linearAuth.configureLinearAuth("client-id", "client-secret");
  modules.linearAuth.__setLinearTokenForTest("test-token");
});

afterEach(() => {
  vi.restoreAllMocks();
});

function lastCallBody(): { query: string; variables: Record<string, unknown> } {
  return JSON.parse(fake.calls.at(-1)!.body);
}

describe("LinearProvider.fetchAIImplementSnapshot — pickup label", () => {
  it("sends the default label as a variable when no row exists, and never inlines it in the query", async () => {
    linearAnswers({ issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } });

    const p = new LinearProvider({});
    await p.fetchAIImplementSnapshot();

    const body = lastCallBody();
    expect(body.variables.label).toBe("AI-Implement");
    expect(body.query).toContain("$label: String!");
    expect(body.query).not.toContain('"AI-Implement"');
    expect(body.query).toContain('nin: ["completed", "canceled", "duplicate"]');
  });

  it("sends the stored label as the variable once set", async () => {
    settings.setOrchestratorSetting("linearPickupLabel", "AI Implement - New");
    linearAnswers({ issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } });

    const p = new LinearProvider({});
    await p.fetchAIImplementSnapshot();

    expect(lastCallBody().variables.label).toBe("AI Implement - New");
  });

  it("a leaf carrying the configured label under a parent carrying it is designated into the feature chain", async () => {
    settings.setOrchestratorSetting("linearPickupLabel", "AI Implement - New");
    linearAnswers({
      issues: {
        nodes: [
          {
            id: "leaf",
            identifier: "ENG-2",
            title: "t",
            description: null,
            team: { id: "team-id", key: "ENG" },
            state: { id: "s", name: "Todo", type: "unstarted" },
            labels: { nodes: [{ id: "l0", name: "AI Implement - New" }] },
            inverseRelations: { nodes: [] },
            children: { nodes: [] },
            parent: {
              identifier: "ENG-1",
              team: { key: "ENG" },
              description: null,
              labels: { nodes: [{ name: "AI Implement - New" }] },
              parent: null,
            },
          },
        ],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    });

    const p = new LinearProvider({});
    const snap = await p.fetchAIImplementSnapshot();

    const leaf = snap.needsPlanning.find((i) => i.id === "leaf")!;
    expect(leaf.featureBranchChain).toEqual([{ identifier: "ENG-1", mode: "feature" }]);
  });

  it("a parent whose child carries only the old default label is treated as undesignated, not the configured label", async () => {
    settings.setOrchestratorSetting("linearPickupLabel", "AI Implement - New");
    linearAnswers({
      issues: {
        nodes: [
          {
            id: "parent",
            identifier: "ENG-1",
            title: "t",
            description: "Closing work spec.",
            team: { id: "team-id", key: "ENG" },
            state: { id: "s", name: "Todo", type: "unstarted" },
            labels: { nodes: [{ id: "l0", name: "AI Implement - New" }] },
            inverseRelations: { nodes: [] },
            children: {
              nodes: [
                {
                  identifier: "ENG-1-c0",
                  state: { type: "unstarted" },
                  labels: { nodes: [{ name: "AI-Implement" }] }, // old default, not the configured label
                },
              ],
            },
            parent: null,
          },
        ],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    });

    const p = new LinearProvider({});
    const snap = await p.fetchAIImplementSnapshot();

    // No child carries the configured label, so the parent is a waiting parent — skipped.
    expect(snap.needsPlanning).toEqual([]);
    expect(snap.readyForImplementation).toEqual([]);
    expect(snap.parentsToFinalize).toEqual([]);
  });

  it.each([false, true])("dispatches closing work with a duplicate child (designated: %s)", async (designated) => {
    settings.setOrchestratorSetting("linearPickupLabel", "AI Implement - New");
    linearAnswers({ issues: {
      nodes: [{
        id: "parent", identifier: "ENG-1", title: "Closing work",
        description: "Closing work spec.", team: { id: "team-id", key: "ENG" },
        state: { id: "s", name: "Todo", type: "unstarted" },
        labels: { nodes: [{ name: "AI Implement - New" }] },
        inverseRelations: { nodes: [] }, parent: null,
        children: { nodes: [
          { identifier: "ENG-2", state: { type: "completed" }, labels: { nodes: [{ name: "AI Implement - New" }] } },
          { identifier: "ENG-3", state: { type: "completed" }, labels: { nodes: [{ name: "AI Implement - New" }] } },
          { identifier: "ENG-4", state: { type: "duplicate" }, labels: { nodes: designated ? [{ name: "AI Implement - New" }] : [] } },
        ] },
      }], pageInfo: { hasNextPage: false, endCursor: null },
    } });

    const snap = await new LinearProvider({}).fetchAIImplementSnapshot();

    expect(snap.needsPlanning).toEqual([expect.objectContaining({
      id: "parent", featureBranchChain: [{ identifier: "ENG-1", mode: "feature" }],
    })]);
    expect(snap.readyForImplementation).toEqual([]);
    expect(snap.parentsToFinalize).toEqual([]);
  });

  it("re-reads the setting on every call — a later save takes effect without re-constructing the provider", async () => {
    const p = new LinearProvider({});
    const empty = { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } };
    linearAnswers(empty, empty);

    await p.fetchAIImplementSnapshot();
    expect(lastCallBody().variables.label).toBe("AI-Implement");

    settings.setOrchestratorSetting("linearPickupLabel", "AI Implement - New");

    await p.fetchAIImplementSnapshot();
    expect(lastCallBody().variables.label).toBe("AI Implement - New");
  });

  it("logs one line naming the active label when the snapshot returns zero open issues", async () => {
    settings.setOrchestratorSetting("linearPickupLabel", "AI Implement - New");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    linearAnswers({ issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } });

    const p = new LinearProvider({});
    await p.fetchAIImplementSnapshot();

    expect(logSpy).toHaveBeenCalledWith('[linear] No open issues carry the pickup label "AI Implement - New"');
  });

  it("does not log the empty-poll line when at least one issue is returned", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    linearAnswers({
      issues: {
        nodes: [
          {
            id: "a",
            identifier: "ENG-1",
            title: "t",
            description: null,
            team: { id: "team-id", key: "ENG" },
            state: { id: "s", name: "Todo", type: "unstarted" },
            labels: { nodes: [{ id: "l0", name: "AI-Implement" }] },
            inverseRelations: { nodes: [] },
            children: { nodes: [] },
            parent: null,
          },
        ],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    });

    const p = new LinearProvider({});
    await p.fetchAIImplementSnapshot();

    expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining("No open issues carry the pickup label"));
  });
});

describe("LinearProvider.createIssue — pickup label matches the poll", () => {
  const team = { teams: { nodes: [{ id: "team-id", key: "ENG" }] } };

  it("attaches a label whose name equals the one the poll then searches for", async () => {
    settings.setOrchestratorSetting("linearPickupLabel", "AI Implement - New");
    const labels = [
      { id: "wrong", name: "ai implement - new", team: { id: "team-id" } },
      { id: "exact", name: "AI Implement - New", team: null },
    ];
    linearAnswers(
      team,
      { issueLabels: { nodes: labels } },
      { issueCreate: { success: true, issue: { id: "i1", identifier: "ENG-1" } } },
      { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } },
    );
    const p = new LinearProvider({});
    await p.createIssue("ENG", { title: "Title", body: "Body" });
    const attached = JSON.parse(fake.calls[2].body).variables.input.labelIds;
    await p.fetchAIImplementSnapshot();

    expect(attached).toHaveLength(1);
    expect(labels.find((label) => label.id === attached[0])?.name).toBe(lastCallBody().variables.label);
  });

  it("refuses to create an issue the poll would not match", async () => {
    linearAnswers(team, { issueLabels: { nodes: [{ id: "wrong", name: "ai-implement", team: null }] } });

    await expect(new LinearProvider({}).createIssue("ENG", { title: "Title", body: "Body" }))
      .rejects.toThrow(/differs from the pickup label "AI-Implement" in case/);
    expect(fake.calls).toHaveLength(2);
  });
});

describe("LinearProvider.fetchFeatureNodeRollUps — pickup label", () => {
  it("sends the label as a GraphQL variable, never inlined in the query", async () => {
    linearAnswers({ issues: { nodes: [] } });

    const p = new LinearProvider({});
    await p.fetchFeatureNodeRollUps();

    const body = lastCallBody();
    expect(body.variables.label).toBe("AI-Implement");
    expect(body.query).toContain("$label: String!");
    expect(body.query).not.toContain('"AI-Implement"');
  });

  it("sends the stored label and uses it to classify the parent as a feature node", async () => {
    settings.setOrchestratorSetting("linearPickupLabel", "AI Implement - New");
    linearAnswers({
      issues: {
        nodes: [
          {
            id: "node-id",
            identifier: "ENG-1",
            description: null,
            team: { key: "ENG" },
            children: {
              nodes: [
                { identifier: "ENG-1-c0", state: { type: "completed" }, labels: { nodes: [{ name: "AI Implement - New" }] } },
              ],
            },
            parent: { identifier: "ENG-0", description: null, labels: { nodes: [{ name: "AI Implement - New" }] } },
          },
        ],
      },
    });

    const p = new LinearProvider({});
    const rollUps = await p.fetchFeatureNodeRollUps();

    expect(lastCallBody().variables.label).toBe("AI Implement - New");
    expect(rollUps).toEqual([
      {
        issueId: "node-id",
        identifier: "ENG-1",
        scopeKey: "ENG",
        mode: "feature",
        parent: { identifier: "ENG-0", mode: "feature" },
        childIdentifiers: ["ENG-1-c0"],
      },
    ]);
  });

  it("a parent whose old-default-labeled ancestor no longer matches the configured label rolls up to base", async () => {
    settings.setOrchestratorSetting("linearPickupLabel", "AI Implement - New");
    linearAnswers({
      issues: {
        nodes: [
          {
            id: "node-id",
            identifier: "ENG-1",
            description: null,
            team: { key: "ENG" },
            children: {
              nodes: [
                { identifier: "ENG-1-c0", state: { type: "completed" }, labels: { nodes: [{ name: "AI Implement - New" }] } },
              ],
            },
            parent: { identifier: "ENG-0", description: null, labels: { nodes: [{ name: "AI-Implement" }] } },
          },
        ],
      },
    });

    const p = new LinearProvider({});
    const [rollUp] = await p.fetchFeatureNodeRollUps();

    expect(rollUp.parent).toBeNull();
  });
});

describe("LinearProvider.fetchSetupFacts — pickup label", () => {
  it("reads and reports the stored label, the one the poll searches for", async () => {
    settings.setOrchestratorSetting("linearPickupLabel", "AI Implement - New");
    linearAnswers({ teams: { nodes: [], pageInfo: { hasNextPage: false } }, issueLabels: { nodes: [], pageInfo: { hasNextPage: false } } });

    const facts = await new LinearProvider({}).fetchSetupFacts(["ENG"]);

    expect(facts).toMatchObject({ token: "minted", pickupLabel: "AI Implement - New" });
    expect((lastCallBody().variables.names as unknown[])[0]).toEqual({ name: { eqIgnoreCase: "AI Implement - New" } });
  });
});

describe("LinearProvider.fetchFeatureNodeRollUps — parked child", () => {
  it("defers the roll-up while a parked child (pickup label + Other) is not terminal", async () => {
    linearAnswers({ issues: { nodes: [{
      id: "node-id",
      identifier: "ENG-1",
      description: null,
      team: { key: "ENG" },
      children: { nodes: [
        { identifier: "ENG-1-c0", state: { type: "completed" }, labels: { nodes: [{ name: "AI-Implement" }] } },
        { identifier: "ENG-1-c1", state: { type: "started" }, labels: { nodes: [{ name: "AI-Implement" }, { name: "Other" }] } },
      ] },
      parent: null,
    }] } });
    const p = new LinearProvider({});
    expect(await p.fetchFeatureNodeRollUps()).toEqual([]);
  });
});


describe("LinearProvider — duplicate terminal state", () => {
  it("allows pickup when the blocker is a duplicate", async () => {
    linearAnswers({ issues: { nodes: [{
      id: "leaf", identifier: "ENG-2", title: "Work", description: "Spec",
      team: { id: "team-id", key: "ENG" },
      state: { name: "Todo", type: "unstarted" },
      labels: { nodes: [{ name: "AI-Implement" }] },
      inverseRelations: { nodes: [{ type: "blocks", issue: { state: { type: "duplicate" } } }] },
      children: { nodes: [] }, parent: null,
    }], pageInfo: { hasNextPage: false, endCursor: null } } });
    const snap = await new LinearProvider({}).fetchAIImplementSnapshot();
    expect(snap.needsPlanning.map((issue) => issue.id)).toEqual(["leaf"]);
  });

  it("allows a roll-up with a designated duplicate child", async () => {
    linearAnswers({ issues: { nodes: [{
      id: "parent", identifier: "ENG-1", description: null, team: { key: "ENG" },
      children: { nodes: [{ identifier: "ENG-2", state: { type: "duplicate" }, labels: { nodes: [{ name: "AI-Implement" }] } }] },
      parent: null,
    }] } });
    expect(await new LinearProvider({}).fetchFeatureNodeRollUps()).toEqual([
      expect.objectContaining({ issueId: "parent", childIdentifiers: ["ENG-2"] }),
    ]);
  });

  it("maps duplicate to cancelled while preserving other lifecycles", async () => {
    linearAnswers({ issues: { nodes: [
      { id: "duplicate", state: { type: "duplicate" } },
      { id: "done", state: { type: "completed" } },
      { id: "cancel", state: { type: "canceled" } },
      { id: "active", state: { type: "started" } },
    ] } });
    expect(await new LinearProvider({}).fetchLifecycleStates(["duplicate", "done", "cancel", "active"]))
      .toEqual(new Map([["duplicate", "cancelled"], ["done", "completed"], ["cancel", "cancelled"], ["active", "active"]]));
  });

  it("does not mutate a duplicate when marking merged or parking for a human", async () => {
    const issue = { state: { type: "duplicate" }, team: { key: "ENG" }, labels: { nodes: [] } };
    linearAnswers({ issue }, { issue });
    const p = new LinearProvider({});
    await p.markMerged("duplicate", "ENG");
    expect(await p.parkForHuman("duplicate", "ENG", "implementation")).toBe(false);
    expect(fake.calls).toHaveLength(2);
    for (const call of fake.calls) expect(JSON.parse(call.body).query).not.toContain("mutation");
  });
});
