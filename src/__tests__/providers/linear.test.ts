import { checkTrackerWrites } from "../../tracker-write-gate.js";
import { initDispatchBreakerTable, parkIssue, unpark } from "../../dispatch-breaker.js";
import { getDb } from "../../dedup.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as mappingConfig from "../../config.js";
import { LinearGraphQLError, LinearLabelWriteError, LinearProvider } from "../../providers/linear.js";
import { ISSUE_STATUS_RECENT_MS, MissingProviderConfigError, PickupLabelCaseError, TrackerUnavailableError, type TicketingProvider } from "../../providers/types.js";
import {
  clearLinearTokenCache,
  configureLinearAuth,
  LinearApiError,
  __setLinearTokenForTest,
  __resetLinearAuthForTest,
} from "../../linear-app-auth.js";
import { makeIssue, makeMapping } from "../helpers/builders.js";
import { fakeFetch, type FakeFetch, type Reply, type ReplyInit } from "../helpers/fake-fetch.js";
import { linearData as data, linearGraphql } from "../helpers/replies/linear.js";

// Linear auth lives in the linear-app-auth singleton now (not on ProviderConfig). Configure it
// and seed a token before every test so the provider's requests carry `Bearer test-token`, and
// no mint round-trip is injected into the request counts these assertions rely on.
beforeEach(() => {
  initDispatchBreakerTable();
  getDb().exec("DELETE FROM dispatch_breaker");
  configureLinearAuth("client-id", "client-secret");
  __setLinearTokenForTest("test-token");
});

const linear = (...replies: Reply[]): FakeFetch => linearGraphql(...replies).install();

const variables = (fake: FakeFetch, n: number) => JSON.parse(fake.calls[n].body).variables;

describe("LinearProvider", () => {
  it("constructor throws when Linear auth is not configured", () => {
    __resetLinearAuthForTest(); // override the beforeEach configuration for this case
    expect(() => new LinearProvider({})).toThrow(MissingProviderConfigError);
  });

  it("constructor succeeds when Linear auth is configured", () => {
    const p = new LinearProvider({});
    expect(p.id).toBe("linear");
  });

  it("satisfies TicketingProvider at the type level", () => {
    const p = new LinearProvider({});
    const provider: TicketingProvider = p;
    expect(provider.id).toBe("linear");
  });
});

describe("LinearProvider.ensureLifecycleLabels", () => {
  const names = ["AI-Planning", "Plan-Complete", "AI-Working", "Ready for Review"];
  const team = () => data({ teams: { nodes: [{ id: "team-eng" }] } });
  const found = (id: string) => data({ issueLabels: { nodes: [{ id, team: { id: "team-eng" } }] } });

  it("reads all labels in order once and sends no requests when cached", async () => {
    const fake = linear(team(), ...names.map(found));
    const provider = new LinearProvider({});
    await expect(provider.ensureLifecycleLabels("ENG")).resolves.toEqual({ ok: true });
    expect(fake.calls).toHaveLength(5);
    expect(variables(fake, 0)).toEqual({ key: "ENG" });
    expect(fake.calls.slice(1).map((_, i) => variables(fake, i + 1))).toEqual(names.map(name => ({ name })));
    expect(fake.calls.every(call => !JSON.parse(call.body).query.includes("mutation"))).toBe(true);
    await expect(provider.ensureLifecycleLabels("ENG")).resolves.toEqual({ ok: true });
    expect(fake.calls).toHaveLength(5);
  });

  it("dispatches with only four existing labels when label creation is forbidden", async () => {
    const fake = linear(team(), ...names.map(found));
    const park = vi.fn();
    expect(await checkTrackerWrites({
      provider: new LinearProvider({}), issue: { id: "test", identifier: "TEST-12", scopeKey: "TEST" },
      phase: "planning", park, comment: vi.fn(), log: vi.fn(),
    })).toBe("dispatch");
    expect(park).not.toHaveBeenCalled();
    expect(fake.calls.every(call => !JSON.parse(call.body).query.includes("mutation"))).toBe(true);
  });

  it.each([true, false])("stops at a refused Plan-Complete create, forwarding permanent=%s, and retries there", async (permanent) => {
    const fake = linear(
      team(), found("planning"), data({ issueLabels: { nodes: [] } }),
      { json: { errors: [{ message: "write refused", extensions: { type: permanent ? "forbidden" : "unknown" } }] } },
      ...names.slice(1).map(found),
    );
    const provider = new LinearProvider({});
    await expect(provider.ensureLifecycleLabels("ENG")).resolves.toEqual({
      ok: false, permanent, label: "Plan-Complete",
      message: 'Linear refused to create label "Plan-Complete" on team ENG: write refused',
    });
    expect(fake.calls).toHaveLength(4);
    expect(variables(fake, 2)).toEqual({ name: "Plan-Complete" });
    expect(variables(fake, 3)).toEqual({ teamId: "team-eng", name: "Plan-Complete", color: "#10B981" });
    await expect(provider.ensureLifecycleLabels("ENG")).resolves.toEqual({ ok: true });
    expect(fake.calls.slice(4).map((_, i) => variables(fake, i + 4).name)).toEqual(names.slice(1));
  });

  it.each([new Error("network down"), "network down"])("returns a transient result for a request rejection: %s", async (error) => {
    const fake = linear(team(), () => { throw error; });
    await expect(new LinearProvider({}).ensureLifecycleLabels("ENG")).resolves.toEqual({
      ok: false, permanent: false, label: "AI-Planning", message: "network down",
    });
    expect(fake.calls).toHaveLength(2);
  });

  it("reuses a created label in its lifecycle verb without another search", async () => {
    const fake = linear(
      team(), data({ issueLabels: { nodes: [] } }),
      data({ issueLabelCreate: { issueLabel: { id: "created-planning" } } }),
      ...names.slice(1).map(found),
      data({ issue: { team: { key: "ENG" } } }),
      data({ issueUpdate: { success: true } }),
      data({ issue: { state: { type: "completed" } } }),
    );
    const provider = new LinearProvider({});
    await expect(provider.ensureLifecycleLabels("ENG")).resolves.toEqual({ ok: true });
    const preparedCalls = fake.calls.length;
    await provider.markPlanningStarted("issue-1", "ENG");
    expect(fake.calls).toHaveLength(preparedCalls + 3);
    expect(variables(fake, preparedCalls + 1)).toEqual({ issueId: "issue-1", input: { addedLabelIds: ["created-planning"] } });
    expect(fake.calls.slice(preparedCalls).every(call => !JSON.parse(call.body).query.includes("issueLabels"))).toBe(true);
  });
});

describe("LinearProvider.postComment", () => {
  it("sends the GraphQL commentCreate mutation with issueId and body", async () => {
    const fake = linear(data({ commentCreate: { success: true } }));

    const p = new LinearProvider({});
    await p.postComment("issue-uuid-1", "Hello body");

    expect(fake.calls[0].url.href).toBe("https://api.linear.app/graphql");
    expect(fake.calls[0].headers.get("Authorization")).toBe("Bearer test-token");
    expect(variables(fake, 0)).toEqual({ issueId: "issue-uuid-1", body: "Hello body" });
  });

  it("throws on Linear HTTP error", async () => {
    linear({ status: 500, text: "boom" });

    const p = new LinearProvider({});
    await expect(p.postComment("i", "b")).rejects.toThrow(/Linear API error/);
  });

  it("throws on Linear GraphQL error", async () => {
    linear({ json: { data: null, errors: [{ message: "Permission denied", path: ["commentCreate"] }] } });

    const p = new LinearProvider({});
    await expect(p.postComment("i", "b")).rejects.toThrow(/Permission denied/);
  });
});

describe("Linear GraphQL failures", () => {
  it.each([
    [undefined, undefined],
    [null, undefined],
    [{}, undefined],
    [[], undefined],
    [42, undefined],
    [false, undefined],
    [{ type: null, code: 42 }, undefined],
    [{ type: "unknown", code: "fallback" }, "unknown"],
    [{ code: "unknown" }, "unknown"],
    [{ type: "FORBIDDEN", code: "forbidden", statusCode: "403" }, "FORBIDDEN"],
    [{ http: { status: 403 } }, undefined],
    [{ type: 42, code: "fallback" }, "fallback"],
    ["malformed", undefined],
  ])("retains the first error and safely reads extensions %j", async (extensions, extensionsType) => {
    linear({ json: { errors: [
      { message: "not allowed to take action", extensions },
      { message: "second error", extensions: { type: "other" } },
    ] } });
    const error = await new LinearProvider({}).postComment("i", "b").catch((err: unknown) => err);
    expect(error).toBeInstanceOf(LinearGraphQLError);
    expect(error).toMatchObject({
      name: "LinearGraphQLError", operation: "commentCreate",
      linearMessage: "not allowed to take action", extensionsType, permanent: false,
      message: "Linear GraphQL error (commentCreate): not allowed to take action",
    });
  });

  it("classifies the recorded scope refusal as permanent through label creation", async () => {
    const refusal = { errors: [{
      message: "Invalid scope: `write` required",
      extensions: {
        type: "forbidden", code: "FORBIDDEN", statusCode: 403,
        userError: true, http: { status: 400 },
      },
    }] };
    linear(
      { json: refusal },
      data({ issue: { team: { key: "THR2" } } }),
      data({ teams: { nodes: [{ id: "team-thr2" }] } }),
      data({ issueLabels: { nodes: [] } }),
      { json: refusal },
    );
    const provider = new LinearProvider({});
    const error = await provider.postComment("i", "b").catch((err: unknown) => err);
    expect(error).toBeInstanceOf(LinearGraphQLError);
    expect(error).toMatchObject({
      permanent: true, extensionsType: "forbidden",
      linearMessage: "Invalid scope: `write` required",
    });
    const labelError = await provider.markPlanningStarted("i", "AII").catch((err: unknown) => err);
    expect(labelError).toBeInstanceOf(LinearLabelWriteError);
    expect(labelError).toBeInstanceOf(LinearGraphQLError);
    expect(labelError).toMatchObject({
      operation: "issueLabelCreate", label: "AI-Planning", teamKey: "THR2", action: "create",
      permanent: true, extensionsType: "forbidden",
      linearMessage: "Invalid scope: `write` required",
    });
  });

  it.each([
    { type: "forbidden" },
    { code: "FORBIDDEN" },
    { statusCode: 403 },
    { type: "unknown", code: "FORBIDDEN" },
  ])("classifies structured permission refusals as permanent %j", async (extensions) => {
    linear({ json: { errors: [{ message: "write refused", extensions }] } });
    await expect(new LinearProvider({}).postComment("i", "b")).rejects.toMatchObject({ permanent: true });
  });

  it("adds label and actual team context to a refused create", async () => {
    linear(
      data({ issue: { team: { key: "THR2" } } }),
      data({ teams: { nodes: [{ id: "team-thr2" }] } }),
      data({ issueLabels: { nodes: [] } }),
      { json: { errors: [{ message: "not allowed to take action", extensions: { code: "unknown" } }] } },
    );
    const error = await new LinearProvider({}).markPlanningStarted("i", "AII").catch((err: unknown) => err);
    expect(error).toBeInstanceOf(LinearLabelWriteError);
    expect(error).toBeInstanceOf(LinearGraphQLError);
    expect(error).toMatchObject({
      name: "LinearLabelWriteError", operation: "issueLabelCreate", label: "AI-Planning",
      teamKey: "THR2", action: "create", linearMessage: "not allowed to take action",
      extensionsType: "unknown", permanent: false,
      message: 'Linear refused to create label "AI-Planning" on team THR2: not allowed to take action',
    });
  });

  it.each([
    ["planning label", (p: LinearProvider) => p.markPlanningStarted("i", "ENG"), 1],
    ["planning state", (p: LinearProvider) => p.markPlanningStarted("i", "ENG"), 2],
    ["plan complete", (p: LinearProvider) => p.markPlanComplete("i", "ENG", { awaitApproval: false }), 1],
    // The two failure setters log a refused label removal and still post their comment (their own block below).
    ["implementing", (p: LinearProvider) => p.markImplementing("i", "ENG"), 1],
    ["PR ready", (p: LinearProvider) => p.markPrReady("i", "ENG", "url"), 1],
    ["merged", (p: LinearProvider) => p.markMerged("i", "ENG"), 1],
    ["clear working", (p: LinearProvider) => p.clearWorkingState("i", "ENG", "planning"), 1],
    ["park", (p: LinearProvider) => p.parkForHuman("i", "ENG", "planning"), 1],
  ] as const)("names issueUpdate for %s failures", async (_name, run, failAt) => {
    let mutations = 0;
    fakeFetch({ "POST /graphql": ({ body }) => {
      const { query } = JSON.parse(body) as { query: string };
      if (query.includes("mutation")) {
        mutations++;
        return mutations === failAt
          ? { json: { errors: [{ message: "write refused" }] } }
          : { json: { data: { issueUpdate: { success: true } } } };
      }
      return { json: { data: {
        issue: { team: { key: "ENG" }, state: { type: "unstarted" }, labels: { nodes: [
          { id: "planning", name: "AI-Planning" }, { id: "working", name: "AI-Working" },
        ] } },
        teams: { nodes: [{ id: "team-eng" }] },
        issueLabels: { nodes: [{ id: "reusable", team: null }] },
        workflowStates: { nodes: [{ id: "state", name: "In Progress", type: "started" }] },
      } } };
    } }).install();
    await expect(run(new LinearProvider({}))).rejects.toMatchObject({
      operation: "issueUpdate", linearMessage: "write refused",
      message: "Linear GraphQL error (issueUpdate): write refused",
    });
  });

  it.each(["lookup", "http"])("does not wrap a label %s failure", async (kind) => {
    const failure = kind === "http" ? { status: 403, text: "refused" }
      : { json: { errors: [{ message: "lookup refused" }] } };
    linear(
      data({ issue: { team: { key: "ENG" } } }),
      data({ teams: { nodes: [{ id: "team-eng" }] } }),
      ...(kind === "http" ? [data({ issueLabels: { nodes: [] } })] : []),
      failure,
    );
    const error = await new LinearProvider({}).markPlanningStarted("i", "ENG").catch((err: unknown) => err);
    expect(error).toBeInstanceOf(kind === "http" ? LinearApiError : LinearGraphQLError);
    expect(error).not.toBeInstanceOf(LinearLabelWriteError);
  });
});

describe("LinearProvider.fetchPlanningContext", () => {
  it("returns the issue's planning comments, authenticated as the app", async () => {
    const fake = linear(data({
      issue: {
        comments: {
          nodes: [
            { body: "## 🏗️ AI Planning: Architecture Analysis\nUse the widget pattern.", createdAt: "2026-01-01T00:00:00Z" },
            { body: "just a regular human comment", createdAt: "2026-01-02T00:00:00Z" },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    }));

    const p = new LinearProvider({});
    const ctx = await p.fetchPlanningContext("issue-uuid-1");

    expect(ctx).toContain("Use the widget pattern.");
    expect(ctx).not.toContain("just a regular human comment");
    expect(fake.calls[0].url.href).toBe("https://api.linear.app/graphql");
    expect(fake.calls[0].headers.get("Authorization")).toBe("Bearer test-token");
  });

  it("returns empty string (never throws) when Linear is unreachable", async () => {
    linear({ status: 500 });

    const p = new LinearProvider({});
    await expect(p.fetchPlanningContext("issue-uuid-1")).resolves.toBe("");
  });
});

describe("LinearProvider.fetchLifecycleStates", () => {
  it("maps Linear state.type to IssueLifecycleState", async () => {
    linear(data({
      issues: {
        nodes: [
          { id: "a", state: { type: "completed" } },
          { id: "b", state: { type: "canceled" } },
          { id: "c", state: { type: "started" } },
          { id: "d", state: { type: "unstarted" } },
        ],
      },
    }));

    const p = new LinearProvider({});
    const states = await p.fetchLifecycleStates(["a", "b", "c", "d", "missing"]);

    expect(states.get("a")).toBe("completed");
    expect(states.get("b")).toBe("cancelled");
    expect(states.get("c")).toBe("active");
    expect(states.get("d")).toBe("active");
    expect(states.has("missing")).toBe(false);
  });

  it("returns empty map when called with empty array, makes no fetch", async () => {
    const fake = linear();
    const p = new LinearProvider({});
    const states = await p.fetchLifecycleStates([]);
    expect(states.size).toBe(0);
    expect(fake.calls).toHaveLength(0);
  });
});

describe("LinearProvider.fetchAIImplementSnapshot", () => {
  afterEach(() => vi.restoreAllMocks());
  beforeEach(() => {
    vi.spyOn(mappingConfig, "getMappings").mockReturnValue({ ENG: makeMapping(), OOL: makeMapping() });
  });
  type Ancestor = { identifier: string; description?: string | null; labels?: string[]; parent?: Ancestor | null };
  type Child = { labels?: string[]; stateType?: string };

  const MULTI_YML = ["```yaml", "# ai-implement.yml", "feature_branch:", '  mode: "multi-issue"', "```"].join("\n");

  function labelNodes(names: string[] | undefined) {
    return { nodes: (names ?? []).map((name) => ({ name })) };
  }
  function ancestorNode(a: Ancestor | null | undefined): unknown {
    if (!a) return null;
    return { identifier: a.identifier, team: { key: a.identifier.split("-")[0] }, description: a.description ?? null, labels: labelNodes(a.labels), parent: ancestorNode(a.parent) };
  }

  // One issue as the snapshot query returns it. Linear derives an identifier from its team's key,
  // so the team key is the identifier's prefix and each child is numbered after its parent.
  function issueNode(overrides: {
    id?: string;
    identifier?: string;
    title?: string;
    description?: string | null;
    stateName?: string;
    stateType?: string;
    labels?: string[];
    inverseRelations?: Array<{ type: string; issue: { state: { type: string } } }>;
    parent?: Ancestor | null;
    children?: Child[];
  } = {}) {
    const identifier = overrides.identifier ?? "ENG-1";
    const [teamKey, number] = identifier.split("-");
    return {
      id: overrides.id ?? "uuid-1",
      identifier,
      title: overrides.title ?? "Title",
      description: overrides.description ?? null,
      team: { id: `team-${teamKey}`, key: teamKey },
      state: {
        id: "state-id",
        name: overrides.stateName ?? "Todo",
        type: overrides.stateType ?? "unstarted",
      },
      labels: { nodes: (overrides.labels ?? []).map((name) => ({ id: `label-${name}`, name })) },
      inverseRelations: { nodes: overrides.inverseRelations ?? [] },
      children: {
        nodes: (overrides.children ?? []).map((c, i) => ({
          identifier: `${teamKey}-${Number(number) + 1 + i}`,
          state: { type: c.stateType ?? "unstarted" },
          labels: labelNodes(c.labels),
        })),
      },
      parent: ancestorNode(overrides.parent),
    };
  }

  function singlePage(nodes: ReturnType<typeof issueNode>[]) {
    return linear(data({ issues: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } }));
  }

  it.each([{ labels: ["AI-Implement"] }, { labels: ["AI-Implement", "Plan-Complete"] }])(
    "refuses cross-mapping nested children before either dispatch queue (%j)",
    async ({ labels }) => {
      vi.mocked(mappingConfig.getMappings).mockReturnValue({ ENG: makeMapping({ repo: "other-repo" }), OOL: makeMapping() });
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      singlePage([issueNode({
        identifier: "ENG-3", labels,
        parent: { identifier: "ENG-2", labels: ["AI-Implement"],
          parent: { identifier: "OOL-1", labels: ["AI-Implement"] } },
      })]);
      const snap = await new LinearProvider({}).fetchAIImplementSnapshot();
      expect(snap.needsPlanning).toEqual([]);
      expect(snap.readyForImplementation).toEqual([]);
      expect(snap.parentsToFinalize).toEqual([]);
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0][0]).toContain("OOL-1");
      expect(log.mock.calls[0][0]).toContain("ENG-3");
    },
  );

  it.each([
    { planned: false, intermediate: "different" },
    { planned: true, intermediate: "different" },
    { planned: false, intermediate: "missing" },
    { planned: true, intermediate: "missing" },
    { planned: false, intermediate: "shared" },
    { planned: true, intermediate: "shared" },
  ])("checks intermediate ancestor mappings before dispatch (%j)", async ({ planned, intermediate }) => {
    vi.mocked(mappingConfig.getMappings).mockReturnValue({
      ENG: makeMapping(),
      ...(intermediate === "missing" ? {} : {
        OOL: makeMapping({ repo: intermediate === "different" ? "other-repo" : "test-repo" }),
      }),
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    singlePage([issueNode({
      identifier: "ENG-3",
      labels: planned ? ["AI-Implement", "Plan-Complete"] : ["AI-Implement"],
      parent: { identifier: "OOL-2", labels: ["AI-Implement"],
        parent: { identifier: "ENG-1", labels: ["AI-Implement"] } },
    })]);
    const snap = await new LinearProvider({}).fetchAIImplementSnapshot();
    if (intermediate === "shared") {
      const queue = planned ? snap.readyForImplementation : snap.needsPlanning;
      expect(queue.map((issue) => issue.identifier)).toEqual(["ENG-3"]);
      expect(queue[0].featureBranchChain).toEqual([
        { identifier: "ENG-1", mode: "feature" },
        { identifier: "OOL-2", mode: "feature" },
      ]);
      expect(log).not.toHaveBeenCalled();
    } else {
      expect(snap.needsPlanning).toEqual([]);
      expect(snap.readyForImplementation).toEqual([]);
      expect(log).toHaveBeenCalledTimes(1);
      const line = log.mock.calls[0][0];
      for (const value of ["ENG-3", "OOL-2", "ENG", "OOL", "test-org/test-repo",
        intermediate === "missing" ? "unmapped" : "test-org/other-repo"]) {
        expect(line).toContain(value);
      }
    }
    expect(snap.parentsToFinalize).toEqual([]);
  });

  it("buckets issues by Plan-Complete label", async () => {
    singlePage([
      issueNode({ id: "a", identifier: "ENG-1", labels: ["AI-Implement", "Plan-Complete"] }),
      issueNode({ id: "b", identifier: "ENG-2", labels: ["AI-Implement"] }),
    ]);

    const p = new LinearProvider({});
    const snap = await p.fetchAIImplementSnapshot();

    expect(snap.readyForImplementation.map((i) => i.id)).toEqual(["a"]);
    expect(snap.needsPlanning.map((i) => i.id)).toEqual(["b"]);
    expect(snap.inProgressCountsByScope).toEqual({});
    expect(snap.readyForImplementation[0].scopeKey).toBe("ENG");
    expect(snap.readyForImplementation[0].nativeStatus).toBe("Todo (unstarted)");
  });

  it("maps parentRef when the issue has a parent; omits it otherwise", async () => {
    singlePage([
      issueNode({
        id: "child",
        identifier: "ENG-2",
        labels: ["AI-Implement", "Plan-Complete"],
        parent: { identifier: "ENG-1", labels: ["AI-Implement"] },
      }),
      issueNode({ id: "orphan", identifier: "ENG-9", labels: ["AI-Implement", "Plan-Complete"] }),
    ]);

    const p = new LinearProvider({});
    const snap = await p.fetchAIImplementSnapshot();

    const child = snap.readyForImplementation.find((i) => i.id === "child")!;
    expect(child.parentRef).toEqual({ identifier: "ENG-1" });
    const orphan = snap.readyForImplementation.find((i) => i.id === "orphan")!;
    expect(orphan.parentRef).toBeUndefined();
  });

  describe("feature-branch grouping", () => {
    it("a leaf under a labeled parent targets the parent's feature-branch chain", async () => {
      singlePage([
        issueNode({
          id: "leaf",
          identifier: "OOL-96",
          labels: ["AI-Implement", "Plan-Complete"],
          parent: { identifier: "OOL-78", labels: ["AI-Implement"] },
        }),
      ]);
      const snap = await new LinearProvider({}).fetchAIImplementSnapshot();
      const leaf = snap.readyForImplementation.find((i) => i.id === "leaf")!;
      expect(leaf.featureBranchChain).toEqual([{ identifier: "OOL-78", mode: "feature" }]);
    });

    it("a leaf under an UNlabeled parent gets no chain (PRs to base)", async () => {
      singlePage([
        issueNode({
          id: "leaf",
          identifier: "OOL-50",
          labels: ["AI-Implement"],
          parent: { identifier: "OOL-40", labels: ["Improvement"] },
        }),
      ]);
      const snap = await new LinearProvider({}).fetchAIImplementSnapshot();
      const leaf = snap.needsPlanning.find((i) => i.id === "leaf")!;
      expect(leaf.featureBranchChain).toBeUndefined();
    });

    it("cascades the chain through labeled grandparents", async () => {
      singlePage([
        issueNode({
          id: "leaf",
          identifier: "OOL-99",
          labels: ["AI-Implement"],
          parent: {
            identifier: "OOL-96",
            labels: ["AI-Implement"],
            parent: { identifier: "OOL-78", labels: ["AI-Implement"] },
          },
        }),
      ]);
      const snap = await new LinearProvider({}).fetchAIImplementSnapshot();
      const leaf = snap.needsPlanning.find((i) => i.id === "leaf")!;
      // base-most first
      expect(leaf.featureBranchChain).toEqual([{ identifier: "OOL-78", mode: "feature" }, { identifier: "OOL-96", mode: "feature" }]);
    });

    it("skips a feature-node parent while any AI-Implement child is in flight", async () => {
      singlePage([
        issueNode({
          id: "parent",
          identifier: "OOL-78",
          labels: ["AI-Implement"],
          children: [
            { labels: ["AI-Implement"], stateType: "completed" },
            { labels: ["AI-Implement"], stateType: "started" }, // still in flight
          ],
        }),
      ]);
      const snap = await new LinearProvider({}).fetchAIImplementSnapshot();
      expect(snap.needsPlanning).toEqual([]);
      expect(snap.readyForImplementation).toEqual([]);
    });

    it("dispatches a feature-node parent once all AI-Implement children are terminal, onto its own branch", async () => {
      singlePage([
        issueNode({
          id: "parent",
          identifier: "OOL-78",
          labels: ["AI-Implement"],
          description: "Closing work spec.",
          children: [
            { labels: ["AI-Implement"], stateType: "completed" },
            { labels: ["AI-Implement"], stateType: "canceled" },
            { labels: ["Improvement"], stateType: "completed" }, // non-AI child, but terminal
          ],
        }),
      ]);
      const snap = await new LinearProvider({}).fetchAIImplementSnapshot();
      const parent = snap.needsPlanning.find((i) => i.id === "parent")!;
      expect(parent.featureBranchChain).toEqual([{ identifier: "OOL-78", mode: "feature" }]);
    });

    it("AII-349 race guard: skips parent when some AI children are Done but unlabeled active children remain", async () => {
      // Operator labeled parent first, then 325/326/327 are Done (by hand) but 328/329
      // are not yet labeled with AI-Implement. The parent must wait — not finalize.
      singlePage([
        issueNode({
          id: "parent",
          identifier: "AII-324",
          labels: ["AI-Implement"],
          description: "Closing work spec.",
          children: [
            { labels: ["AI-Implement"], stateType: "completed" }, // 325 — Done by hand
            { labels: ["AI-Implement"], stateType: "completed" }, // 326 — Done by hand
            { labels: ["AI-Implement"], stateType: "completed" }, // 327 — Done by hand
            { labels: [], stateType: "unstarted" },               // 328 — not yet labeled
            { labels: [], stateType: "unstarted" },               // 329 — not yet labeled
          ],
        }),
      ]);
      const snap = await new LinearProvider({}).fetchAIImplementSnapshot();
      expect(snap.needsPlanning).toEqual([]);
      expect(snap.readyForImplementation).toEqual([]);
      expect(snap.parentsToFinalize).toEqual([]);
    });

    it("AII-349 race guard: does not finalize blank-spec parent when unlabeled active children remain", async () => {
      singlePage([
        issueNode({
          id: "parent",
          identifier: "AII-324",
          labels: ["AI-Implement"],
          description: null, // blank spec → would finalize if guard didn't apply
          children: [
            { labels: ["AI-Implement"], stateType: "completed" },
            { labels: [], stateType: "unstarted" }, // not yet labeled
          ],
        }),
      ]);
      const snap = await new LinearProvider({}).fetchAIImplementSnapshot();
      expect(snap.parentsToFinalize).toEqual([]);
    });

    it("AII-349 race guard: non-AI child in terminal state does NOT gate dispatch", async () => {
      // A non-AI child that is Done (e.g. completed by human outside the pipeline) should
      // not block the parent — only active undesignated children trigger the guard.
      singlePage([
        issueNode({
          id: "parent",
          identifier: "OOL-78",
          labels: ["AI-Implement"],
          description: "Closing work spec.",
          children: [
            { labels: ["AI-Implement"], stateType: "completed" },
            { labels: ["Improvement"], stateType: "completed" }, // non-AI, terminal — OK
            { labels: ["Improvement"], stateType: "canceled" },  // non-AI, terminal — OK
          ],
        }),
      ]);
      const snap = await new LinearProvider({}).fetchAIImplementSnapshot();
      const parent = snap.needsPlanning.find((i) => i.id === "parent")!;
      expect(parent).toBeDefined();
      expect(parent.featureBranchChain).toEqual([{ identifier: "OOL-78", mode: "feature" }]);
    });

    it("skips a labeled parent whose children are not yet AI-Implement (race guard)", async () => {
      singlePage([
        issueNode({
          id: "parent",
          identifier: "OOL-78",
          labels: ["AI-Implement"],
          children: [{ labels: ["Improvement"], stateType: "unstarted" }],
        }),
      ]);
      const snap = await new LinearProvider({}).fetchAIImplementSnapshot();
      expect(snap.needsPlanning).toEqual([]);
      expect(snap.readyForImplementation).toEqual([]);
    });

    it("targets a multi-issue parent's branch when the parent's ai-implement.yml selects it", async () => {
      singlePage([
        issueNode({
          id: "leaf",
          identifier: "OOL-87",
          labels: ["AI-Implement"],
          parent: { identifier: "OOL-78", description: MULTI_YML, labels: ["AI-Implement"] },
        }),
      ]);
      const snap = await new LinearProvider({}).fetchAIImplementSnapshot();
      expect(snap.needsPlanning[0].featureBranchChain).toEqual([{ identifier: "OOL-78", mode: "multi-issue" }]);
    });

    it("leaves feature-node behaviour unchanged when there is no ai-implement.yml", async () => {
      singlePage([
        issueNode({
          id: "leaf",
          identifier: "OOL-87",
          labels: ["AI-Implement"],
          parent: { identifier: "OOL-78", description: null, labels: ["AI-Implement"] },
        }),
      ]);
      const snap = await new LinearProvider({}).fetchAIImplementSnapshot();
      expect(snap.needsPlanning[0].featureBranchChain).toEqual([{ identifier: "OOL-78", mode: "feature" }]);
    });

    it("resolves each ancestor's mode independently when modes are mixed", async () => {
      singlePage([
        issueNode({
          id: "leaf",
          identifier: "OOL-87",
          labels: ["AI-Implement"],
          parent: {
            identifier: "OOL-78",
            description: MULTI_YML,
            labels: ["AI-Implement"],
            parent: { identifier: "OOL-70", description: null, labels: ["AI-Implement"] },
          },
        }),
      ]);
      const snap = await new LinearProvider({}).fetchAIImplementSnapshot();
      expect(snap.needsPlanning[0].featureBranchChain).toEqual([
        { identifier: "OOL-70", mode: "feature" },
        { identifier: "OOL-78", mode: "multi-issue" },
      ]);
    });

    it("puts a multi-issue parent's own closing work on its multi-issue branch", async () => {
      singlePage([
        issueNode({
          id: "parent",
          identifier: "OOL-78",
          labels: ["AI-Implement"],
          description: `Closing work spec.\n\n${MULTI_YML}`,
          children: [
            { labels: ["AI-Implement"], stateType: "completed" },
            { labels: ["AI-Implement"], stateType: "canceled" },
          ],
        }),
      ]);
      const snap = await new LinearProvider({}).fetchAIImplementSnapshot();
      const parent = snap.needsPlanning.find((i) => i.id === "parent")!;
      expect(parent.featureBranchChain).toEqual([{ identifier: "OOL-78", mode: "multi-issue" }]);
    });

    it("strips the config block from the description handed to the runner", async () => {
      const descWithConfig = `Group of unrelated work.\n\n${MULTI_YML}`;
      singlePage([
        issueNode({
          id: "parent",
          identifier: "OOL-78",
          labels: ["AI-Implement"],
          description: descWithConfig,
          children: [
            { labels: ["AI-Implement"], stateType: "completed" },
          ],
        }),
      ]);
      const snap = await new LinearProvider({}).fetchAIImplementSnapshot();
      const parent = snap.needsPlanning.find((i) => i.id === "parent")!;
      expect(parent.description).toBe("Group of unrelated work.");
      expect(parent.description).not.toContain("feature_branch");
    });

    it("finalizes an empty-spec grouping parent (null description) instead of dispatching", async () => {
      singlePage([
        issueNode({
          id: "parent",
          identifier: "OOL-78",
          labels: ["AI-Implement"],
          description: null,
          children: [
            { labels: ["AI-Implement"], stateType: "completed" },
            { labels: ["AI-Implement"], stateType: "canceled" },
          ],
        }),
      ]);
      const snap = await new LinearProvider({}).fetchAIImplementSnapshot();
      expect(snap.needsPlanning).toEqual([]);
      expect(snap.readyForImplementation).toEqual([]);
      expect(snap.parentsToFinalize).toEqual([
        { issueId: "parent", identifier: "OOL-78", scopeKey: "OOL" },
      ]);
    });

    it("finalizes an empty-spec grouping parent (ai-implement.yml-only description) instead of dispatching", async () => {
      singlePage([
        issueNode({
          id: "parent",
          identifier: "OOL-78",
          labels: ["AI-Implement"],
          description: MULTI_YML,
          children: [
            { labels: ["AI-Implement"], stateType: "completed" },
          ],
        }),
      ]);
      const snap = await new LinearProvider({}).fetchAIImplementSnapshot();
      expect(snap.needsPlanning).toEqual([]);
      expect(snap.readyForImplementation).toEqual([]);
      expect(snap.parentsToFinalize).toEqual([
        { issueId: "parent", identifier: "OOL-78", scopeKey: "OOL" },
      ]);
    });

    it("dispatches a non-empty-spec grouping parent normally (no regression)", async () => {
      singlePage([
        issueNode({
          id: "parent",
          identifier: "OOL-78",
          labels: ["AI-Implement"],
          description: "## Do the work\n\nActual spec here.",
          children: [
            { labels: ["AI-Implement"], stateType: "completed" },
            { labels: ["AI-Implement"], stateType: "canceled" },
          ],
        }),
      ]);
      const snap = await new LinearProvider({}).fetchAIImplementSnapshot();
      const parent = snap.needsPlanning.find((i) => i.id === "parent")!;
      expect(parent.featureBranchChain).toEqual([{ identifier: "OOL-78", mode: "feature" }]);
      expect(snap.parentsToFinalize).toEqual([]);
    });
  });

  it("counts AI-Working / AI-Planning issues by scope and excludes them from buckets", async () => {
    singlePage([
      issueNode({ id: "a", identifier: "T1-1", labels: ["AI-Implement", "AI-Working"] }),
      issueNode({ id: "b", identifier: "T2-1", labels: ["AI-Implement", "AI-Planning"] }),
    ]);

    const p = new LinearProvider({});
    const snap = await p.fetchAIImplementSnapshot();

    expect(snap.inProgressCountsByScope).toEqual({ T1: 1, T2: 1 });
    expect(snap.needsPlanning).toEqual([]);
    expect(snap.readyForImplementation).toEqual([]);
  });

  it("skips record-parked issues until unparked", async () => {
    parkIssue("a", "planning", "stuck", null);
    singlePage([
      issueNode({ id: "a", identifier: "ENG-1", labels: ["AI-Implement"] }),
      issueNode({ id: "b", identifier: "ENG-2", labels: ["AI-Implement"] }),
    ]);

    const snap = await new LinearProvider({}).fetchAIImplementSnapshot();

    expect(snap.needsPlanning.map((i) => i.id)).toEqual(["b"]);
    expect(snap.readyForImplementation).toEqual([]);
    unpark("a");
    singlePage([issueNode({ id: "a", identifier: "ENG-1", labels: ["AI-Implement", "AI-Needs-Human"] })]);
    expect((await new LinearProvider({}).fetchAIImplementSnapshot()).needsPlanning.map(i => i.id)).toEqual(["a"]);
  });

  it("does not count a record-parked working issue against capacity", async () => {
    parkIssue("a", "implementation", "stuck", null);
    singlePage([
      issueNode({ id: "a", identifier: "ENG-1", labels: ["AI-Implement", "AI-Working"] }),
      issueNode({ id: "b", identifier: "ENG-2", labels: ["AI-Implement", "AI-Working"] }),
    ]);

    const snap = await new LinearProvider({}).fetchAIImplementSnapshot();

    expect(snap.inProgressCountsByScope).toEqual({ ENG: 1 });
  });

  it("skips issues with Ready for Review label", async () => {
    singlePage([
      issueNode({ id: "a", identifier: "ENG-1", labels: ["AI-Implement", "Ready for Review"] }),
      issueNode({ id: "b", identifier: "ENG-2", labels: ["AI-Implement"] }),
    ]);

    const p = new LinearProvider({});
    const snap = await p.fetchAIImplementSnapshot();

    expect(snap.needsPlanning.map((i) => i.id)).toEqual(["b"]);
    expect(snap.readyForImplementation).toEqual([]);
    expect(snap.inProgressCountsByScope).toEqual({});
  });

  it("skips issues blocked by an open issue, includes ones whose blocker is completed", async () => {
    singlePage([
      issueNode({
        id: "a",
        identifier: "ENG-1",
        labels: ["AI-Implement"],
        inverseRelations: [{ type: "blocks", issue: { state: { type: "started" } } }],
      }),
      issueNode({
        id: "b",
        identifier: "ENG-2",
        labels: ["AI-Implement"],
        inverseRelations: [{ type: "blocks", issue: { state: { type: "completed" } } }],
      }),
    ]);

    const p = new LinearProvider({});
    const snap = await p.fetchAIImplementSnapshot();

    expect(snap.needsPlanning.map((i) => i.id)).toEqual(["b"]);
    expect(snap.readyForImplementation).toEqual([]);
  });
});

describe("LinearProvider.fetchFeatureNodeRollUps", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  function page(nodes: unknown[], pageInfo = { hasNextPage: false, endCursor: null as string | null }): Reply {
    return data({ issues: { nodes, pageInfo } });
  }
  const labels = (...names: string[]) => ({ nodes: names.map((name) => ({ name })) });
  const MULTI_YML = ["```yaml", "# ai-implement.yml", "feature_branch:", '  mode: "multi-issue"', "```"].join("\n");

  it("returns feature nodes with parent target; non-feature parent → null (base)", async () => {
    linear(page([
      { id: "ool-107-id", identifier: "OOL-107", description: null, team: { key: "OOL" },
        children: { nodes: [{ identifier: "OOL-108", state: { type: "completed" }, labels: labels("AI-Implement") }] },
        parent: { identifier: "OOL-106", description: null, labels: labels("AI-Implement") } },
      // OOL-107 is completed and labeled (it is in this page), so Linear lists it among its parent's children.
      { id: "ool-106-id", identifier: "OOL-106", description: null, team: { key: "OOL" },
        children: { nodes: [
          { identifier: "OOL-107", state: { type: "completed" }, labels: labels("AI-Implement") },
          { identifier: "OOL-109", state: { type: "canceled" }, labels: labels("AI-Implement") },
        ] },
        parent: null },
    ]));
    const rollUps = await new LinearProvider({}).fetchFeatureNodeRollUps();
    expect(rollUps).toEqual([
      { issueId: "ool-107-id", identifier: "OOL-107", scopeKey: "OOL", mode: "feature", parent: { identifier: "OOL-106", mode: "feature" }, childIdentifiers: ["OOL-108"] },
      { issueId: "ool-106-id", identifier: "OOL-106", scopeKey: "OOL", mode: "feature", parent: null, childIdentifiers: ["OOL-107", "OOL-109"] },
    ]);
  });

  it("excludes completed issues that are not feature nodes (no AI-Implement child)", async () => {
    linear(page([
      { id: "ool-50-id", identifier: "OOL-50", description: null, team: { key: "OOL" },
        children: { nodes: [{ identifier: "OOL-52", state: { type: "completed" }, labels: labels("Improvement") }] }, parent: null },
      { id: "ool-51-id", identifier: "OOL-51", description: null, team: { key: "OOL" },
        children: { nodes: [] }, parent: null },
    ]));
    const rollUps = await new LinearProvider({}).fetchFeatureNodeRollUps();
    expect(rollUps).toEqual([]);
  });

  it("carries each node's and its parent's mode onto the roll-up", async () => {
    linear(page([
      {
        id: "ool-78-id",
        identifier: "OOL-78",
        description: MULTI_YML,
        team: { key: "OOL" },
        children: { nodes: [{ identifier: "OOL-87", state: { type: "completed" }, labels: labels("AI-Implement") }] },
        parent: { identifier: "OOL-70", description: null, labels: labels("AI-Implement") },
      },
    ]));
    const [rollUp] = await new LinearProvider({}).fetchFeatureNodeRollUps();
    expect(rollUp.mode).toBe("multi-issue");
    expect(rollUp.parent).toEqual({ identifier: "OOL-70", mode: "feature" });
    expect(rollUp.childIdentifiers).toEqual(["OOL-87"]);
  });

  // AII-609: a node's own tracker state reaching "completed" must not be trusted as a
  // proxy for "all its children are terminal too" — the roll-up gate re-checks live.
  it("defers the roll-up while a designated child is not yet terminal (AII-609)", async () => {
    linear(page([
      { id: "aii-604-id", identifier: "AII-604", description: null, team: { key: "AII" },
        children: { nodes: [
          { identifier: "AII-607", state: { type: "completed" }, labels: labels("AI-Implement") },
          { identifier: "AII-608", state: { type: "started" }, labels: labels("AI-Implement") }, // still in flight
        ] },
        parent: null },
    ]));
    const rollUps = await new LinearProvider({}).fetchFeatureNodeRollUps();
    expect(rollUps).toEqual([]);
  });

  it("pages through every match so a feature node on a later page is found", async () => {
    const filler = Array.from({ length: 100 }, (_, i) => ({
      id: `aii-${1000 + i}-id`, identifier: `AII-${1000 + i}`, description: null, team: { key: "AII" }, children: { nodes: [] }, parent: null,
    }));
    const fake = linear(
      page(filler, { hasNextPage: true, endCursor: "c1" }),
      page(
        [{ id: "aii-682-id", identifier: "AII-682", description: null, team: { key: "AII" },
          children: { nodes: [{ identifier: "AII-683", state: { type: "completed" }, labels: labels("AI-Implement") }] },
          parent: null }],
      ),
    );
    const rollUps = await new LinearProvider({}).fetchFeatureNodeRollUps();
    expect(rollUps.map((r) => r.identifier)).toEqual(["AII-682"]);
    expect(fake.calls).toHaveLength(2);
    expect(variables(fake, 0).after).toBeNull();
    expect(variables(fake, 0).first).toBe(100);
    expect(variables(fake, 1).after).toBe("c1");
  });

  it("stops after 20 pages and warns once when every page has a next page", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Each page carries one completed issue that is not a feature node, as a real page past the cursor does.
    const fake = linear(...Array.from({ length: 20 }, (_, i) => page(
      [{ id: `aii-${2000 + i}-id`, identifier: `AII-${2000 + i}`, description: null, team: { key: "AII" }, children: { nodes: [] }, parent: null }],
      { hasNextPage: true, endCursor: `c${i}` },
    )));
    await new LinearProvider({}).fetchFeatureNodeRollUps();
    expect(fake.calls).toHaveLength(20);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("fetchFeatureNodeRollUps");
  });
});

// ----- Lifecycle verb tests -----

describe("LinearProvider.markPlanningStarted", () => {
  it("uses the issue's Linear team when the provided scope key points elsewhere", async () => {
    const fake = linear(
      // 1. getTeamKeyForIssue
      data({ issue: { team: { key: "THR2" } } }),
      // 2. getTeamIdByKey for the issue team, not the caller-provided scope key
      data({ teams: { nodes: [{ id: "team-thr2", key: "THR2" }] } }),
      // 3. ensureTeamLabel: same label exists on another team only, so create one for THR2
      data({ issueLabels: { nodes: [{ id: "label-other-team", team: { id: "team-other" } }] } }),
      // 4. ensureTeamLabel: create team-scoped label
      data({ issueLabelCreate: { issueLabel: { id: "label-thr2-planning" } } }),
      // addLabelToIssue: issueUpdate (no preceding read)
      data({ issueUpdate: { success: true } }),
      // 7. transitionToInProgressIfMovable — non-movable, so no state update
      data({ issue: { state: { type: "started" } } }),
    );

    const p = new LinearProvider({});
    await p.markPlanningStarted("issue-1", "AII");

    expect(variables(fake, 1)).toEqual({ key: "THR2" });
    expect(variables(fake, 3)).toEqual({ teamId: "team-thr2", name: "AI-Planning", color: "#8B5CF6" });
    expect(variables(fake, 4)).toEqual({ issueId: "issue-1", input: { addedLabelIds: ["label-thr2-planning"] } });
  });

  it("ensures AI-Planning label, adds it to the issue, and transitions to In Progress when movable", async () => {
    const fake = linear(
      // 1. getTeamKeyForIssue
      data({ issue: { team: { key: "ENG" } } }),
      // 2. getTeamIdByKey
      data({ teams: { nodes: [{ id: "team-uuid", key: "ENG" }] } }),
      // 3. ensureTeamLabel — find existing AI-Planning label (workspace-level)
      data({ issueLabels: { nodes: [{ id: "label-planning", team: null }] } }),
      // addLabelToIssue: issueUpdate (no preceding read)
      data({ issueUpdate: { success: true } }),
      // 6. transitionToInProgressIfMovable — fetch state.type (movable)
      data({ issue: { state: { type: "unstarted" } } }),
      // 7. getInProgressStateId — workflowStates query (team id is cached)
      data({ workflowStates: { nodes: [{ id: "state-inprog", name: "In Progress", type: "started" }] } }),
      // 8. updateIssueState
      data({ issueUpdate: { success: true } }),
    );

    const p = new LinearProvider({});
    await p.markPlanningStarted("issue-1", "ENG");

    expect(fake.calls).toHaveLength(7);
    expect(variables(fake, 6)).toEqual({ issueId: "issue-1", stateId: "state-inprog" });
  });

  it("does not transition state when issue is in a non-movable state", async () => {
    const fake = linear(
      data({ issue: { team: { key: "ENG" } } }),
      data({ teams: { nodes: [{ id: "team-uuid", key: "ENG" }] } }),
      data({ issueLabels: { nodes: [{ id: "label-planning", team: null }] } }),
      data({ issueUpdate: { success: true } }),
      // state.type fetch returns "started" — not movable
      data({ issue: { state: { type: "started" } } }),
    );

    const p = new LinearProvider({});
    await p.markPlanningStarted("issue-1", "ENG");

    expect(fake.calls).toHaveLength(5);
  });

  it("creates AI-Planning label with #8B5CF6 color when not found", async () => {
    const fake = linear(
      data({ issue: { team: { key: "ENG" } } }),
      data({ teams: { nodes: [{ id: "team-uuid", key: "ENG" }] } }),
      // ensureTeamLabel: search returns empty → create
      data({ issueLabels: { nodes: [] } }),
      data({ issueLabelCreate: { issueLabel: { id: "new-label" } } }),
      data({ issueUpdate: { success: true } }),
      // state.type fetch (movable)
      data({ issue: { state: { type: "backlog" } } }),
      data({ workflowStates: { nodes: [{ id: "state-inprog", name: "In Progress", type: "started" }] } }),
      data({ issueUpdate: { success: true } }),
    );

    const p = new LinearProvider({});
    await p.markPlanningStarted("issue-1", "ENG");

    expect(variables(fake, 2)).toEqual({ name: "AI-Planning" });
    expect(variables(fake, 3)).toEqual({ teamId: "team-uuid", name: "AI-Planning", color: "#8B5CF6" });
  });
});

describe("LinearProvider.markPlanComplete", () => {
  it("swaps AI-Planning for Plan-Complete in one issueUpdate, resolved via the issue's team key", async () => {
    const fake = linear(
      // 1. getTeamKeyForIssue
      data({ issue: { team: { key: "ENG" } } }),
      // 2. getTeamIdByKey
      data({ teams: { nodes: [{ id: "team-uuid", key: "ENG" }] } }),
      // 3. ensureTeamLabel: find existing Plan-Complete (workspace-level)
      data({ issueLabels: { nodes: [{ id: "label-pc", team: null }] } }),
      // 4. labelIdsByName: find AI-Planning
      data({ issue: { labels: { nodes: [{ id: "lp", name: "AI-Planning" }, { id: "lo", name: "Other" }] } } }),
      // 5. one issueUpdate for the swap
      data({ issueUpdate: { success: true } }),
    );

    const p = new LinearProvider({});
    await p.markPlanComplete("issue-1", "ENG", { awaitApproval: false });

    expect(fake.calls).toHaveLength(5);
    expect(variables(fake, 4)).toEqual({ issueId: "issue-1", input: { addedLabelIds: ["label-pc"], removedLabelIds: ["lp"] } });
  });

  it("creates Plan-Complete with #10B981 when not found", async () => {
    const fake = linear(
      data({ issue: { team: { key: "ENG" } } }),
      data({ teams: { nodes: [{ id: "team-uuid", key: "ENG" }] } }),
      // ensureTeamLabel: search returns empty → create
      data({ issueLabels: { nodes: [] } }),
      data({ issueLabelCreate: { issueLabel: { id: "new-label" } } }),
      data({ issue: { labels: { nodes: [] } } }),
      data({ issueUpdate: { success: true } }),
    );

    const p = new LinearProvider({});
    await p.markPlanComplete("issue-1", "ENG", { awaitApproval: false });

    expect(variables(fake, 2)).toEqual({ name: "Plan-Complete" });
    expect(variables(fake, 3)).toEqual({ teamId: "team-uuid", name: "Plan-Complete", color: "#10B981" });
  });
});

describe("LinearProvider.markImplementing", () => {
  it("ensures AI-Working label and adds it to the issue (no state transition when not movable)", async () => {
    const fake = linear(
      data({ issue: { team: { key: "ENG" } } }),
      data({ teams: { nodes: [{ id: "team-uuid", key: "ENG" }] } }),
      data({ issueLabels: { nodes: [{ id: "label-aw", team: null }] } }),
      data({ issueUpdate: { success: true } }),
      // state.type fetch returns "started" — not movable, no transition
      data({ issue: { state: { type: "started" } } }),
    );

    const p = new LinearProvider({});
    await p.markImplementing("issue-1", "ENG");

    expect(fake.calls).toHaveLength(5);
    expect(variables(fake, 3)).toEqual({ issueId: "issue-1", input: { addedLabelIds: ["label-aw"] } });
  });

  it("does not transition state when issue is in a non-movable state", async () => {
    const fake = linear(
      data({ issue: { team: { key: "ENG" } } }),
      data({ teams: { nodes: [{ id: "team-uuid", key: "ENG" }] } }),
      data({ issueLabels: { nodes: [{ id: "label-aw", team: null }] } }),
      data({ issueUpdate: { success: true } }),
      // state.type "completed" — not movable
      data({ issue: { state: { type: "completed" } } }),
    );

    const p = new LinearProvider({});
    await p.markImplementing("issue-1", "ENG");

    // 4 setup/label requests + 1 state.type query, but no getInProgressStateId/updateIssueState
    expect(fake.calls).toHaveLength(5);
  });

  it("transitions state to In Progress when issue is in a movable state", async () => {
    const fake = linear(
      data({ issue: { team: { key: "ENG" } } }),
      data({ teams: { nodes: [{ id: "team-uuid", key: "ENG" }] } }),
      data({ issueLabels: { nodes: [{ id: "label-aw", team: null }] } }),
      data({ issueUpdate: { success: true } }),
      // state.type "backlog" — movable
      data({ issue: { state: { type: "backlog" } } }),
      // getInProgressStateId
      data({ workflowStates: { nodes: [{ id: "state-inprog", name: "In Progress", type: "started" }] } }),
      // updateIssueState
      data({ issueUpdate: { success: true } }),
    );

    const p = new LinearProvider({});
    await p.markImplementing("issue-1", "ENG");

    expect(fake.calls).toHaveLength(7);
    expect(variables(fake, 6)).toEqual({ issueId: "issue-1", stateId: "state-inprog" });
  });

  it("creates AI-Working label with #F59E0B color when not found", async () => {
    const fake = linear(
      data({ issue: { team: { key: "ENG" } } }),
      data({ teams: { nodes: [{ id: "team-uuid", key: "ENG" }] } }),
      data({ issueLabels: { nodes: [] } }),
      data({ issueLabelCreate: { issueLabel: { id: "new-label" } } }),
      data({ issueUpdate: { success: true } }),
      // state.type fetch — not movable to keep the request count minimal
      data({ issue: { state: { type: "started" } } }),
    );

    const p = new LinearProvider({});
    await p.markImplementing("issue-1", "ENG");

    expect(variables(fake, 3)).toEqual({ teamId: "team-uuid", name: "AI-Working", color: "#F59E0B" });
  });
});

describe("LinearProvider.markPrReady", () => {
  /** Linear answering each of markPrReady's requests by what it asks, so a test holds whatever order they come in. */
  const workspace = (labels: Array<{ id: string; team: { id: string } | null }>) => {
    const created: unknown[] = [];
    const fake = fakeFetch({ "POST /graphql": (call) => {
      const { query, variables: vars } = JSON.parse(call.body) as { query: string; variables: Record<string, unknown> };
      if (query.includes("issueLabelCreate")) {
        created.push(vars);
        return data({ issueLabelCreate: { issueLabel: { id: "label-rfr-eng" } } }) as ReplyInit;
      }
      if (query.includes("issueLabels(")) return data({ issueLabels: { nodes: labels } }) as ReplyInit;
      if (query.includes("teams(")) return data({ teams: { nodes: [{ id: "team-eng", key: "ENG" }] } }) as ReplyInit;
      if (query.includes("team { key }")) return data({ issue: { team: { key: "ENG" } } }) as ReplyInit;
      if (query.includes("labels { nodes { id name } }")) return data({ issue: { labels: { nodes: [{ id: "lw", name: "AI-Working" }] } } }) as ReplyInit;
      if (query.includes("issueUpdate")) return data({ issueUpdate: { success: true } }) as ReplyInit;
      return data({ commentCreate: { success: true } }) as ReplyInit;
    } }).install();
    const labelSwap = () => fake.calls.map((c) => JSON.parse(c.body)).find((b) => b.query.includes("issueUpdate"))?.variables.input.addedLabelIds;
    return { created, labelSwap };
  };

  it("creates Ready for Review in the issue's team when no label exists, which needs no workspace admin", async () => {
    const linearApi = workspace([]);
    await new LinearProvider({}).markPrReady("issue-1", "ENG", "https://github.com/o/r/pull/7");

    expect(linearApi.created).toEqual([{ teamId: "team-eng", name: "Ready for Review", color: "#4ecdc4" }]);
    expect(linearApi.labelSwap()).toEqual(["label-rfr-eng"]);
  });

  it("never applies another team's Ready for Review label, which this team's issues cannot carry", async () => {
    const linearApi = workspace([{ id: "label-rfr-ops", team: { id: "team-ops" } }]);
    await new LinearProvider({}).markPrReady("issue-1", "ENG", "https://github.com/o/r/pull/7");

    expect(linearApi.created).toEqual([{ teamId: "team-eng", name: "Ready for Review", color: "#4ecdc4" }]);
    expect(linearApi.labelSwap()).toEqual(["label-rfr-eng"]);
  });

  it("keeps Ready for Review's label apart from the AI-Working label the same team already resolved", async () => {
    const fake = linear(
      // markImplementing: team key, team id, AI-Working search, update, state (not movable)
      data({ issue: { team: { key: "ENG" } } }),
      data({ teams: { nodes: [{ id: "team-uuid", key: "ENG" }] } }),
      data({ issueLabels: { nodes: [{ id: "label-aw", team: null }] } }),
      data({ issueUpdate: { success: true } }),
      data({ issue: { state: { type: "started" } } }),
      // markPrReady: team key, then its own search, since the team id is cached and its label is not
      data({ issue: { team: { key: "ENG" } } }),
      data({ issueLabels: { nodes: [{ id: "label-rfr", team: null }] } }),
      data({ issue: { labels: { nodes: [{ id: "label-aw", name: "AI-Working" }] } } }),
      data({ issueUpdate: { success: true } }),
      data({ commentCreate: { success: true } }),
    );

    const p = new LinearProvider({});
    await p.markImplementing("issue-1", "ENG");
    await p.markPrReady("issue-1", "ENG", "https://github.com/o/r/pull/7");

    expect(variables(fake, 6)).toEqual({ name: "Ready for Review" });
    expect(variables(fake, 8)).toEqual({ issueId: "issue-1", input: { addedLabelIds: ["label-rfr"], removedLabelIds: ["label-aw"] } });
  });

  it("swaps AI-Working for Ready for Review atomically and posts a PR comment", async () => {
    const fake = linear(
      // 1. getTeamKeyForIssue
      data({ issue: { team: { key: "ENG" } } }),
      // 2. getTeamIdByKey
      data({ teams: { nodes: [{ id: "team-uuid", key: "ENG" }] } }),
      // 3. ensureTeamLabel: find the existing Ready for Review (workspace-level)
      data({ issueLabels: { nodes: [{ id: "label-rfr", team: null }] } }),
      // 4. fetch issue labels for swap
      data({ issue: { labels: { nodes: [{ id: "lw", name: "AI-Working" }, { id: "lo", name: "Other" }] } } }),
      // 5. issueUpdate label swap
      data({ issueUpdate: { success: true } }),
      // 6. postComment
      data({ commentCreate: { success: true } }),
    );

    const p = new LinearProvider({});
    await p.markPrReady("issue-1", "ENG", "https://github.com/o/r/pull/7");

    expect(fake.calls).toHaveLength(6);
    expect(variables(fake, 4)).toEqual({ issueId: "issue-1", input: { addedLabelIds: ["label-rfr"], removedLabelIds: ["lw"] } });
    expect(variables(fake, 5)).toEqual({
      issueId: "issue-1",
      body: "AI implementation PR: https://github.com/o/r/pull/7",
    });
  });
});

describe("LinearProvider.parkForHuman", () => {
  it("adds no labels, removes active labels, and keeps pickup and legacy labels", async () => {
    const fake = linear(
      data({ issue: { state: { type: "started" }, team: { key: "ENG" } } }),
      data({ issue: { labels: { nodes: [
        { id: "lw", name: "AI-Working" }, { id: "lp", name: "AI-Planning" },
        { id: "li", name: "AI-Implement" }, { id: "lnh", name: "AI-Needs-Human" },
      ] } } }),
      data({ issueUpdate: { success: true } }),
    );

    const p = new LinearProvider({});
    const internals = p as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const ensure = vi.spyOn(internals, "ensureTeamLabel").mockResolvedValue("lnh");
    const add = vi.spyOn(internals, "addLabelToIssue").mockResolvedValue(undefined);

    await expect(p.parkForHuman("issue-1", "ENG", "implementation")).resolves.toBe(true);

    expect(ensure).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
    expect(fake.calls).toHaveLength(3);
    expect(variables(fake, 2)).toEqual({ issueId: "issue-1", input: { removedLabelIds: ["lw", "lp"] } });
  });

  it.each(["completed", "canceled"])("returns false and changes nothing on a %s issue", async (type) => {
    const fake = linear(data({ issue: { state: { type }, team: { key: "ENG" } } }));
    const p = new LinearProvider({});
    await expect(p.parkForHuman("issue-1", "ENG", "implementation")).resolves.toBe(false);
    expect(fake.calls).toHaveLength(1);
  });
});

describe("LinearProvider.clearWorkingState", () => {
  it("removes AI-Working and AI-Planning in one issueUpdate, leaving other labels alone", async () => {
    const fake = linear(
      data({ issue: { labels: { nodes: [{ id: "lw", name: "AI-Working" }, { id: "lp", name: "AI-Planning" }, { id: "lo", name: "Other" }] } } }),
      data({ issueUpdate: { success: true } }),
    );

    const p = new LinearProvider({});
    await p.clearWorkingState("issue-1", "ENG", "implementation");

    expect(fake.calls).toHaveLength(2);
    expect(variables(fake, 1)).toEqual({ issueId: "issue-1", input: { removedLabelIds: ["lw", "lp"] } });
  });

  it("removes only the label the issue carries", async () => {
    const fake = linear(
      data({ issue: { labels: { nodes: [{ id: "lp", name: "AI-Planning" }, { id: "lo", name: "Other" }] } } }),
      data({ issueUpdate: { success: true } }),
    );

    const p = new LinearProvider({});
    await p.clearWorkingState("issue-1", "ENG", "implementation");

    expect(variables(fake, 1)).toEqual({ issueId: "issue-1", input: { removedLabelIds: ["lp"] } });
  });

  it.each([[[{ id: "lo", name: "Other" }]], [[]]])("sends no mutation when neither label is present (%j)", async (nodes) => {
    const fake = linear(data({ issue: { labels: { nodes } } }));

    const p = new LinearProvider({});
    await p.clearWorkingState("issue-1", "ENG", "implementation");

    expect(fake.calls).toHaveLength(1);
  });
});

describe("LinearProvider.markPlanningFailed", () => {
  it("removes AI-Planning label and posts a failure comment", async () => {
    const fake = linear(
      data({ issue: { labels: { nodes: [{ id: "lblP", name: "AI-Planning" }, { id: "lo", name: "Other" }] } } }),
      data({ issueUpdate: { success: true } }),
      data({ commentCreate: { success: true } }),
    );

    const p = new LinearProvider({});
    const commented = await p.markPlanningFailed("issue-1", "ENG", "GraphQL exploded");

    expect(fake.calls).toHaveLength(3);
    expect(variables(fake, 1)).toEqual({ issueId: "issue-1", input: { removedLabelIds: ["lblP"] } });
    expect(variables(fake, fake.calls.length - 1).body).toContain("Planning failed: GraphQL exploded");
    expect(commented).toBe(true);
  });
});

describe("LinearProvider.markImplementationFailed", () => {
  it("removes AI-Working label and posts a failure comment", async () => {
    const fake = linear(
      data({ issue: { labels: { nodes: [{ id: "lblW", name: "AI-Working" }, { id: "lo", name: "Other" }] } } }),
      data({ issueUpdate: { success: true } }),
      data({ commentCreate: { success: true } }),
    );

    const p = new LinearProvider({});
    const commented = await p.markImplementationFailed("issue-1", "ENG", "tests timed out");

    expect(fake.calls).toHaveLength(3);
    expect(variables(fake, 1)).toEqual({ issueId: "issue-1", input: { removedLabelIds: ["lblW"] } });
    expect(variables(fake, fake.calls.length - 1).body).toContain("Implementation failed: tests timed out");
    expect(commented).toBe(true);
  });
});

// A failure classification always reaches the ticket, even when Linear refuses the label removal (AII-1546).
describe.each([
  ["markPlanningFailed", "AI-Planning", "Planning failed"],
  ["markImplementationFailed", "AI-Working", "Implementation failed"],
] as const)("LinearProvider.%s when the label removal is refused", (method, label, phrase) => {
  it("still posts its failure comment", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fake = linear(
      data({ issue: { labels: { nodes: [{ id: "lbl", name: label }, { id: "lo", name: "Other" }] } } }),
      { json: { errors: [{ message: "write refused" }] } },
      data({ commentCreate: { success: true } }),
    );
    expect(await new LinearProvider({})[method]("issue-1", "ENG", "boom")).toBe(true);
    expect(variables(fake, fake.calls.length - 1).body).toContain(`${phrase}: boom`);
  });
});

describe("LinearProvider.markMerged", () => {
  it("moves a started issue to Done and drops the Ready for Review and Plan-Complete labels", async () => {
    const fake = linear(
      // 1. fetch issue state, team key, and labels
      data({ issue: { state: { type: "started" }, team: { key: "ENG" }, labels: { nodes: [{ id: "L1", name: "Ready for Review" }, { id: "LP", name: "Plan-Complete" }, { id: "L2", name: "bug" }] } } }),
      // 2. getTeamIdByKey
      data({ teams: { nodes: [{ id: "team-uuid", key: "ENG" }] } }),
      // 3. getCompletedStateId: workflowStates query
      data({ workflowStates: { nodes: [{ id: "s-rel", name: "Released", type: "completed" }, { id: "s-done", name: "Done", type: "completed" }] } }),
      // 4. issueUpdate: move state + drop label
      data({ issueUpdate: { success: true } }),
    );

    const p = new LinearProvider({});
    await p.markMerged("issue-1", "ENG");

    expect(fake.calls).toHaveLength(4);
    expect(variables(fake, 3)).toEqual({ issueId: "issue-1", input: { stateId: "s-done", removedLabelIds: ["L1", "LP"] } });
  });

  describe.each(["completed", "canceled"])("already %s", (type) => {
    it.each([
      ["both", ["Ready for Review", "Plan-Complete"]],
      ["review only", ["Ready for Review"]],
      ["plan only", ["Plan-Complete"]],
    ])("cleans %s labels without a state write or lookup", async (_name, names) => {
      const fake = linear(
        data({ issue: { state: { type }, team: { key: "ENG" }, labels: { nodes: [
          ...names.map((name, i) => ({ id: `cleanup-${i}`, name })),
          { id: "bug", name: "bug" }, { id: "pickup", name: "AI-Implement" },
        ] } } }),
        data({ issueUpdate: { success: true } }),
      );

      await new LinearProvider({}).markMerged("issue-1", "ENG");

      expect(fake.calls).toHaveLength(2);
      expect(variables(fake, 1)).toEqual({ issueId: "issue-1", input: { removedLabelIds: names.map((_, i) => `cleanup-${i}`) } });
      expect(JSON.parse(fake.calls[1].body).query).toContain("issueUpdate");
      expect(fake.calls.every(call => !JSON.parse(call.body).query.includes("workflowStates"))).toBe(true);
    });

    it.each([{ nodes: [] }, { nodes: [{ id: "bug", name: "bug" }] }])("does not write when labels are clean (%j)", async ({ nodes }) => {
      const fake = linear(data({ issue: { state: { type }, team: { key: "ENG" }, labels: { nodes } } }));
      await new LinearProvider({}).markMerged("issue-1", "ENG");
      expect(fake.calls).toHaveLength(1);
    });
  });

  it("no-ops when the issue is missing", async () => {
    const fake = linear(data({ issue: null }));
    await new LinearProvider({}).markMerged("issue-1", "ENG");
    expect(fake.calls).toHaveLength(1);
  });

  it("falls back to the first completed state when none is named Done", async () => {
    const fake = linear(
      // 1. fetch issue state, team key, labels
      data({ issue: { state: { type: "unstarted" }, team: { key: "ENG" }, labels: { nodes: [] } } }),
      // 2. getTeamIdByKey
      data({ teams: { nodes: [{ id: "team-uuid", key: "ENG" }] } }),
      // 3. workflowStates — only "Shipped", no "Done"
      data({ workflowStates: { nodes: [{ id: "s-shipped", name: "Shipped", type: "completed" }] } }),
      // 4. issueUpdate
      data({ issueUpdate: { success: true } }),
    );

    const p = new LinearProvider({});
    await p.markMerged("issue-1", "ENG");

    expect(variables(fake, 3)).toEqual({ issueId: "issue-1", input: { stateId: "s-shipped" } });
  });

  it("removes only Ready for Review and Plan-Complete, and never sends a full label set", async () => {
    const fake = linear(
      data({ issue: { state: { type: "started" }, team: { key: "ENG" }, labels: { nodes: [{ id: "L1", name: "Ready for Review" }, { id: "LP", name: "Plan-Complete" }, { id: "L2", name: "bug" }, { id: "L3", name: "AI-Implement" }] } } }),
      data({ teams: { nodes: [{ id: "team-uuid", key: "ENG" }] } }),
      data({ workflowStates: { nodes: [{ id: "s-done", name: "Done", type: "completed" }] } }),
      data({ issueUpdate: { success: true } }),
    );

    const p = new LinearProvider({});
    await p.markMerged("issue-1", "ENG");

    expect(variables(fake, 3).input).toEqual({ stateId: "s-done", removedLabelIds: ["L1", "LP"] });
    expect(variables(fake, 3)).not.toHaveProperty("labelIds");
  });
});

describe("LinearProvider.issueUrl", () => {
  it("uses linearWorkspaceUrl when provided", () => {
    const p = new LinearProvider({ linearWorkspaceUrl: "https://linear.app/acme" });
    expect(p.issueUrl(makeIssue({ identifier: "ENG-1" }))).toBe("https://linear.app/acme/issue/ENG-1");
  });

  it("falls back to https://linear.app when workspace URL is unset", () => {
    const p = new LinearProvider({});
    expect(p.issueUrl(makeIssue({ identifier: "ENG-1" }))).toBe("https://linear.app/issue/ENG-1");
  });
});

describe("LinearProvider.findByKey", () => {
  it("returns null for malformed identifiers", async () => {
    const fake = linear();
    const p = new LinearProvider({});
    expect(await p.findByKey("not a key")).toBeNull();
    expect(fake.calls).toHaveLength(0);
  });

  it("returns null when the GraphQL query yields no nodes", async () => {
    linear(data({ issues: { nodes: [] } }));
    const p = new LinearProvider({});
    expect(await p.findByKey("ENG-999")).toBeNull();
  });

  it("bubbles non-404 errors from the Linear API", async () => {
    linear({ status: 500, text: "boom" });
    const p = new LinearProvider({});
    await expect(p.findByKey("ENG-1")).rejects.toThrow(/Linear API error/);
  });

  it("throws an HTTP error as a LinearApiError carrying Linear's status and body", async () => {
    linear({ status: 403, text: "forbidden" });
    const err = await new LinearProvider({}).findByKey("ENG-1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LinearApiError);
    expect(err).toMatchObject({ status: 403, bodyText: "forbidden", message: expect.stringContaining("Linear API error: 403") });
  });

  it("returns a TicketIssue when found", async () => {
    linear(data({
      issues: {
        nodes: [{
          id: "issue-uuid", identifier: "ENG-1", title: "Hello", description: "World\n\n```yaml\n# ai-implement.yml\nmodels: { review: specialist }\n```",
          team: { key: "ENG" }, state: { name: "Todo", type: "unstarted" },
        }],
      },
    }));
    const p = new LinearProvider({});
    const issue = await p.findByKey("ENG-1");
    expect(issue).toEqual({
      id: "issue-uuid", identifier: "ENG-1", title: "Hello", description: "World",
      issueModels: { review: "specialist" }, scopeKey: "ENG", nativeStatus: "Todo (unstarted)",
    });
  });
});

describe("LinearProvider.listIssuesPage", () => {
  // The tracker export passes the stored mapping with the requested team as its teamKey.
  const mapping = makeMapping({ teamKey: "ENG" });
  const page = {
    issues: {
      nodes: [{
        id: "u1", identifier: "ENG-1", title: "T", description: "D", branchName: "eng-1",
        createdAt: "2026-12-01T10:00:00.000Z",
        state: { name: "Todo", type: "unstarted" }, labels: { nodes: [{ name: "AI-Implement" }] },
        project: { name: "P" }, parent: { identifier: "ENG-0" },
        comments: { nodes: [{ body: "hi", user: { name: "A" }, createdAt: "2026-01-01T00:00:00Z" }] },
        relations: { nodes: [{ type: "blocks", relatedIssue: { identifier: "ENG-2" } }] },
      }],
      pageInfo: { hasNextPage: true, endCursor: "cur" },
    },
  };

  it("filters review-child enumeration on the server", async () => {
    const fake = linear(data({ issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } }));
    await new LinearProvider({}).listIssuesPage(mapping, null, { titlePrefix: "[roll-up-review]" });
    const body = JSON.parse(fake.calls[0].body);
    expect(body.query).toContain("title: { startsWith: $title }");
    expect(body.query).toContain("$title: String");
    expect(body.variables).toEqual({ teamKey: "ENG", first: 50, after: null, title: "[roll-up-review]" });
  });

  it("retains the title filter for an explicitly supplied empty prefix", async () => {
    const fake = linear(data(page));
    await new LinearProvider({}).listIssuesPage(mapping, "cur", { titlePrefix: "" });
    const body = JSON.parse(fake.calls[0].body);
    expect(body.query).toContain("$title: String");
    expect(body.query).toContain("title: { startsWith: $title }");
    expect(body.variables).toEqual({ teamKey: "ENG", first: 50, after: "cur", title: "" });
  });

  it("does not stamp sourceSystem or team on the records", async () => {
    linear(data(page));
    const result = await new LinearProvider({}).listIssuesPage(mapping, null);
    expect(result.issues[0]).not.toHaveProperty("sourceSystem");
    expect(result.issues[0]).not.toHaveProperty("team");
  });

  it("selects createdAt and carries it from the GraphQL node", async () => {
    const fake = linear(data(page));
    const result = await new LinearProvider({}).listIssuesPage(mapping, null);
    expect(JSON.parse(fake.calls[0].body).query.split("comments(")[0]).toContain("createdAt");
    expect(result.issues[0].createdAt).toBe("2026-12-01T10:00:00.000Z");
  });

  it("sends first 50 and the cursor", async () => {
    const fake = linear(data(page), data(page));
    const p = new LinearProvider({});
    await p.listIssuesPage(mapping, null);
    await p.listIssuesPage(mapping, "cur");
    for (const call of fake.calls) {
      const { query } = JSON.parse(call.body);
      expect(query).toContain("issues(filter: { team: { key: { eq: $teamKey } } },");
      expect(query).not.toContain("$title");
      expect(query).not.toContain("title:");
      expect(query).not.toContain("startsWith");
    }
    expect([variables(fake, 0), variables(fake, 1)]).toEqual([
      { teamKey: "ENG", first: 50, after: null },
      { teamKey: "ENG", first: 50, after: "cur" },
    ]);
  });

  it("throws on a non-OK response", async () => {
    linear({ status: 500, text: "Internal Server Error" });
    await expect(new LinearProvider({}).listIssuesPage(mapping, null)).rejects.toThrow(/Linear API error/);
  });

  it("throws on GraphQL errors instead of returning an empty page", async () => {
    linear({ json: { data: null, errors: [{ message: "bad", path: ["issues"] }] } });
    await expect(new LinearProvider({}).listIssuesPage(mapping, null)).rejects.toThrow(/GraphQL error/);
  });

  it("throws TrackerUnavailableError without calling fetch when auth is unconfigured", async () => {
    const fake = linear();
    const p = new LinearProvider({});
    __resetLinearAuthForTest();
    await expect(p.listIssuesPage(mapping, null)).rejects.toBeInstanceOf(TrackerUnavailableError);
    expect(fake.calls).toHaveLength(0);
  });
});

describe("LinearProvider.fetchSetupFacts", () => {
  /** Linear's answer to the read, for the requested teams and the labels matching the requested names. */
  const answer = (
    teams: Array<{ key: string; states: string[] }>,
    labels: Array<{ name: string; team: string | null }>,
    cutOff: { teams?: boolean; labels?: boolean } = {},
  ) => data({
    teams: {
      nodes: teams.map((t) => ({
        key: t.key,
        started: { nodes: t.states.includes("started") ? [{ id: `${t.key}-started` }] : [] },
        completed: { nodes: t.states.includes("completed") ? [{ id: `${t.key}-completed` }] : [] },
      })),
      pageInfo: { hasNextPage: cutOff.teams ?? false },
    },
    issueLabels: {
      nodes: labels.map((l) => ({ name: l.name, team: l.team === null ? null : { key: l.team } })),
      pageInfo: { hasNextPage: cutOff.labels ?? false },
    },
  });

  it("reads every fact in one request, which is a query and never a mutation", async () => {
    const fake = linear(answer([], []));
    await new LinearProvider({}).fetchSetupFacts(["ENG", "OPS"]);

    expect(fake.calls).toHaveLength(1);
    const { query } = JSON.parse(fake.calls[0].body);
    expect(query.trim()).toMatch(/^query\b/);
    expect(query).not.toMatch(/\bmutation\b/);
    expect(variables(fake, 0)).toEqual({
      keys: ["ENG", "OPS"],
      names: ["AI-Implement", "AI-Planning", "Plan-Complete", "AI-Working", "Ready for Review"].map((name) => ({ name: { eqIgnoreCase: name } })),
    });
  });

  it("asks each team for one state of each type, which keeps the read under Linear's complexity cap", async () => {
    const fake = linear(answer([], []));
    await new LinearProvider({}).fetchSetupFacts(["ENG"]);

    // A state list with no `first` is priced at 50 states a team, which Linear refused live at 250 teams.
    const { query } = JSON.parse(fake.calls[0].body);
    expect(query).toMatch(/started: states\(first: 1, filter: \{ type: \{ eq: "started" \} \}\)/);
    expect(query).toMatch(/completed: states\(first: 1, filter: \{ type: \{ eq: "completed" \} \}\)/);
  });

  it("returns each team's state types, and files each label under every name it matches ignoring case", async () => {
    linear(answer(
      [
        { key: "ENG", states: ["started", "completed"] },
        { key: "DEV", states: ["started"] },
        { key: "QA", states: ["completed"] },
        { key: "OPS", states: [] },
      ],
      [{ name: "AI-Implement", team: null }, { name: "ai-working", team: "ENG" }, { name: "Ready for Review", team: null }],
    ));
    const facts = await new LinearProvider({}).fetchSetupFacts(["ENG", "DEV", "QA", "OPS", "GONE"]);

    expect(facts).toEqual({
      kind: "linear",
      token: "minted",
      pickupLabel: "AI-Implement",
      teams: { ENG: ["started", "completed"], DEV: ["started"], QA: ["completed"], OPS: [] },
      labels: {
        "AI-Implement": [{ name: "AI-Implement", teamKey: null }],
        "AI-Planning": [],
        "Plan-Complete": [],
        "AI-Working": [{ name: "ai-working", teamKey: "ENG" }],
        "Ready for Review": [{ name: "Ready for Review", teamKey: null }],
      },
    });
  });

  it("asks both lists whether a next page exists, so a cut-off list can be caught", async () => {
    const fake = linear(answer([], []));
    await new LinearProvider({}).fetchSetupFacts(["ENG"]);

    const { query } = JSON.parse(fake.calls[0].body) as { query: string };
    const teamsRead = query.slice(query.indexOf("teams("), query.indexOf("issueLabels("));
    const labelsRead = query.slice(query.indexOf("issueLabels("));
    expect(teamsRead).toContain("pageInfo { hasNextPage }");
    expect(labelsRead).toContain("pageInfo { hasNextPage }");
  });

  it("refuses a team list cut off at one page, rather than let a team past it read as one the app cannot see", async () => {
    linear(answer([{ key: "ENG", states: ["started"] }], [{ name: "AI-Implement", team: null }], { teams: true }));
    await expect(new LinearProvider({}).fetchSetupFacts(["ENG"])).rejects.toThrow("More teams match than one read returns.");
  });

  it("refuses a label list cut off at one page, rather than let it read as a missing label", async () => {
    linear(answer([{ key: "ENG", states: ["started"] }], [{ name: "AI-Implement", team: null }], { labels: true }));
    await expect(new LinearProvider({}).fetchSetupFacts(["ENG"])).rejects.toThrow("More labels match than one read returns.");
  });

  it("reports a refused credential as facts, with Linear's status, and sends no query", async () => {
    clearLinearTokenCache();
    fakeFetch({ "POST /oauth/token": { status: 401, text: "invalid_client" } }).install();

    expect(await new LinearProvider({}).fetchSetupFacts(["ENG"])).toEqual({
      kind: "linear",
      token: "refused",
      status: 401,
      error: "Linear token mint failed (401): invalid_client",
    });
  });

  it("reports Linear unreachable at the token mint with no status", async () => {
    clearLinearTokenCache();
    fakeFetch({ "POST /oauth/token": () => { throw new TypeError("fetch failed"); } }).install();

    expect(await new LinearProvider({}).fetchSetupFacts(["ENG"])).toEqual({ kind: "linear", token: "refused", status: null, error: "fetch failed" });
  });

  it("reports a cached token Linear has revoked, which no new mint replaces, as refused credentials", async () => {
    // The beforeEach token is cached and in date, so only the query reveals it was revoked, as a rotated client secret does.
    const fake = fakeFetch({
      "POST /graphql": { status: 401, text: "Authentication required" },
      "POST /oauth/token": { status: 401, text: "invalid_client" },
    }).install();

    expect(await new LinearProvider({}).fetchSetupFacts(["ENG"])).toEqual({
      kind: "linear",
      token: "refused",
      status: 401,
      error: "Linear token mint failed (401): invalid_client",
    });
    expect(fake.calls.map((call) => call.path)).toEqual(["/graphql", "/oauth/token", "/oauth/token"]);
  });

  it("rethrows a query Linear refuses while the app's token still holds, with no extra mint", async () => {
    // No token route: a mint would fail the test.
    const fake = fakeFetch({ "POST /graphql": { status: 400, text: "Query too complex" } }).install();

    const read = new LinearProvider({}).fetchSetupFacts(["ENG"]);
    await expect(read).rejects.toBeInstanceOf(LinearApiError);
    await expect(read).rejects.toMatchObject({ status: 400 });
    expect(fake.calls.map((call) => call.path)).toEqual(["/graphql"]);
  });
});

import { runChildIssueContract, runPrClosedUnmergedContract } from "./contract.js";
import * as settings from "../../orchestrator-settings.js";

runChildIssueContract("LinearProvider", async () => {
  vi.spyOn(settings, "getLinearPickupLabel").mockReturnValue("Custom Pickup");
  const fake = linear(
    data({ issue: { id: "parent", team: { id: "team" } } }),
    data({ issueLabels: { nodes: [{ id: "pickup", name: "Custom Pickup", team: null }] } }),
    data({ issueCreate: { success: true, issue: { id: "child", identifier: "TEST-2" } } }),
  );
  return { provider: new LinearProvider({}), parentId: "parent", scopeKey: "TEAM", inspect: async () => {
    const input = variables(fake, 2).input;
    expect(variables(fake, 1)).toEqual({ name: "Custom Pickup" });
    return { title: input.title, body: input.description, parentId: input.parentId,
      scopeKey: input.teamId === "team" ? "TEAM" : "", pickupReady: input.labelIds.includes("pickup") };
  } };
});

describe("LinearProvider.createChildIssue", () => {
  it("reads changed settings on every creation before any poll", async () => {
    const setting = vi.spyOn(settings, "getLinearPickupLabel").mockReturnValue("First");
    const fake = linear(
      data({ issue: { id: "p", team: { id: "t" } } }),
      data({ issueLabels: { nodes: [{ id: "one", name: "First", team: null }] } }),
      data({ issueCreate: { success: true, issue: { id: "c1", identifier: "T-1" } } }),
      data({ issue: { id: "p", team: { id: "t" } } }),
      data({ issueLabels: { nodes: [{ id: "two", name: "Second", team: { id: "t" } }] } }),
      data({ issueCreate: { success: true, issue: { id: "c2", identifier: "T-2" } } }),
    );
    const p = new LinearProvider({});
    await p.createChildIssue("p", "T", { title: "Title", body: "Body" });
    setting.mockReturnValue("Second");
    await p.createChildIssue("p", "T", { title: "Title", body: "Body" });
    expect(variables(fake, 2).input.labelIds).toEqual(["one"]);
    expect(variables(fake, 5).input.labelIds).toEqual(["two"]);
  });

  it("refuses unavailable or wrong-case pickup labels", async () => {
    vi.spyOn(settings, "getLinearPickupLabel").mockReturnValue("Pickup");
    const fake = linear(
      data({ issue: { id: "p", team: { id: "t" } } }),
      data({ issueLabels: { nodes: [{ id: "wrong", name: "pickup", team: null }, { id: "other", name: "Pickup", team: { id: "other" } }] } }),
    );
    await expect(new LinearProvider({}).createChildIssue("p", "T", { title: "Title", body: "Body" })).rejects.toThrow(/unavailable/);
    expect(fake.calls).toHaveLength(2);
  });

  it("propagates a refused creation", async () => {
    vi.spyOn(settings, "getLinearPickupLabel").mockReturnValue("Pickup");
    linear(data({ issue: { id: "p", team: { id: "t" } } }),
      data({ issueLabels: { nodes: [{ id: "label", name: "Pickup", team: null }] } }),
      data({ issueCreate: { success: false, issue: null } }));
    await expect(new LinearProvider({}).createChildIssue("p", "T", { title: "Title", body: "Body" })).rejects.toThrow(/creation failed/);
  });
});

describe("LinearProvider.createIssue", () => {
  it("creates one top-level issue with the pickup label and no parent", async () => {
    vi.spyOn(settings, "getLinearPickupLabel").mockReturnValue("Pickup");
    const fake = linear(
      data({ teams: { nodes: [{ id: "team-t", key: "T" }] } }),
      data({ issueLabels: { nodes: [{ id: "pickup", name: "Pickup", team: null }] } }),
      data({ issueCreate: { success: true, issue: { id: "i1", identifier: "T-1" } } }),
    );
    const created = await new LinearProvider({}).createIssue("T", { title: "Title", body: "Body" });
    expect(fake.calls).toHaveLength(3);
    expect(variables(fake, 0)).toEqual({ key: "T" });
    expect(variables(fake, 2)).toEqual({
      input: { teamId: "team-t", title: "Title", description: "Body", labelIds: ["pickup"] },
    });
    expect(variables(fake, 2).input).not.toHaveProperty("parentId");
    expect(created).toEqual({ id: "i1", identifier: "T-1", url: "https://linear.app/issue/T-1" });
  });

  it("creates the pickup label before the issue when the team has none", async () => {
    vi.spyOn(settings, "getLinearPickupLabel").mockReturnValue("Pickup");
    const fake = linear(
      data({ teams: { nodes: [{ id: "team-t", key: "T" }] } }),
      data({ issueLabels: { nodes: [] } }),
      data({ issueLabelCreate: { issueLabel: { id: "new-label" } } }),
      data({ issueCreate: { success: true, issue: { id: "i1", identifier: "T-1" } } }),
    );
    await new LinearProvider({}).createIssue("T", { title: "Title", body: "Body" });
    expect(fake.calls).toHaveLength(4);
    expect(variables(fake, 2)).toEqual({ teamId: "team-t", name: "Pickup", color: "#5E6AD2" });
    expect(variables(fake, 3).input.labelIds).toEqual(["new-label"]);
  });

  it("reads the pickup label setting on every call", async () => {
    const setting = vi.spyOn(settings, "getLinearPickupLabel").mockReturnValue("First");
    const fake = linear(
      data({ teams: { nodes: [{ id: "team-t", key: "T" }] } }),
      data({ issueLabels: { nodes: [{ id: "one", name: "First", team: null }] } }),
      data({ issueCreate: { success: true, issue: { id: "i1", identifier: "T-1" } } }),
      data({ issueLabels: { nodes: [{ id: "two", name: "Second", team: null }] } }),
      data({ issueCreate: { success: true, issue: { id: "i2", identifier: "T-2" } } }),
    );
    const p = new LinearProvider({});
    await p.createIssue("T", { title: "Title", body: "Body" });
    setting.mockReturnValue("Second");
    await p.createIssue("T", { title: "Title", body: "Body" });
    expect(variables(fake, 1)).toEqual({ name: "First" });
    expect(variables(fake, 3)).toEqual({ name: "Second" });
    expect(variables(fake, 2).input.labelIds).toEqual(["one"]);
    expect(variables(fake, 4).input.labelIds).toEqual(["two"]);
  });

  it.each([
    ["team", { id: "team-t" }],
    ["workspace", null],
  ])("refuses a wrong-case %s label before any mutation", async (_scope, team) => {
    vi.spyOn(settings, "getLinearPickupLabel").mockReturnValue("AI-Implement");
    const fake = linear(
      data({ teams: { nodes: [{ id: "team-t", key: "T" }] } }),
      data({ issueLabels: { nodes: [{ id: "wrong", name: "ai-implement", team }] } }),
    );
    const failure = new LinearProvider({}).createIssue("T", { title: "Title", body: "Body" });
    await expect(failure).rejects.toBeInstanceOf(PickupLabelCaseError);
    await expect(failure).rejects.toThrow(/"ai-implement".*"AI-Implement".*Rename the label to exactly AI-Implement.*\/admin#settings/);
    expect(fake.calls).toHaveLength(2);
    for (const call of fake.calls) expect(JSON.parse(call.body).query).not.toContain("mutation");
  });

  it("attaches the exact workspace label over a wrong-case team label", async () => {
    vi.spyOn(settings, "getLinearPickupLabel").mockReturnValue("Pickup");
    const fake = linear(
      data({ teams: { nodes: [{ id: "team-t", key: "T" }] } }),
      data({ issueLabels: { nodes: [{ id: "wrong", name: "pickup", team: { id: "team-t" } }, { id: "exact", name: "Pickup", team: null }] } }),
      data({ issueCreate: { success: true, issue: { id: "i1", identifier: "T-1" } } }),
    );
    await new LinearProvider({}).createIssue("T", { title: "Title", body: "Body" });
    expect(fake.calls).toHaveLength(3);
    expect(variables(fake, 2).input.labelIds).toEqual(["exact"]);
  });

  it("creates the exact label when only another team has a wrong-case one", async () => {
    vi.spyOn(settings, "getLinearPickupLabel").mockReturnValue("Pickup");
    const fake = linear(
      data({ teams: { nodes: [{ id: "team-t", key: "T" }] } }),
      data({ issueLabels: { nodes: [{ id: "other", name: "pickup", team: { id: "team-other" } }] } }),
      data({ issueLabelCreate: { issueLabel: { id: "new-label" } } }),
      data({ issueCreate: { success: true, issue: { id: "i1", identifier: "T-1" } } }),
    );
    await new LinearProvider({}).createIssue("T", { title: "Title", body: "Body" });
    expect(variables(fake, 2)).toEqual({ teamId: "team-t", name: "Pickup", color: "#5E6AD2" });
    expect(variables(fake, 3).input.labelIds).toEqual(["new-label"]);
  });

  it("throws on an unknown team with no issueCreate", async () => {
    const fake = linear(data({ teams: { nodes: [] } }));
    await expect(new LinearProvider({}).createIssue("NOPE", { title: "T", body: "B" })).rejects.toThrow(/not found/);
    expect(fake.calls).toHaveLength(1);
  });

  it("throws when the pickup label cannot be created, before any issueCreate", async () => {
    vi.spyOn(settings, "getLinearPickupLabel").mockReturnValue("Pickup");
    const fake = linear(
      data({ teams: { nodes: [{ id: "team-t", key: "T" }] } }),
      data({ issueLabels: { nodes: [] } }),
      { json: { errors: [{ message: "not allowed", extensions: { code: "unknown" } }] } },
    );
    await expect(new LinearProvider({}).createIssue("T", { title: "T", body: "B" })).rejects.toBeInstanceOf(LinearLabelWriteError);
    expect(fake.calls).toHaveLength(3);
  });

  it("throws when Linear refuses the creation or returns no issue", async () => {
    vi.spyOn(settings, "getLinearPickupLabel").mockReturnValue("Pickup");
    linear(
      data({ teams: { nodes: [{ id: "team-t", key: "T" }] } }),
      data({ issueLabels: { nodes: [{ id: "pickup", name: "Pickup", team: null }] } }),
      data({ issueCreate: { success: false, issue: null } }),
    );
    await expect(new LinearProvider({}).createIssue("T", { title: "T", body: "B" })).rejects.toThrow(/creation failed/);
  });
});


describe("LinearProvider.listIssueStatuses", () => {
  beforeEach(() => {
    vi.spyOn(settings, "getLinearPickupLabel").mockReturnValue("AI-Implement");
  });
  afterEach(() => { vi.restoreAllMocks(); });
  const mapping = makeMapping({ teamKey: "ENG" });
  const node = (type = "started", names = ["AI-Implement"], id = "uuid") => ({
    id, identifier: "ENG-1", title: "Status", url: "https://api.example/issue",
    updatedAt: "2026-01-01T12:00:00Z", state: { name: "Workflow", type },
    labels: { nodes: names.map(name => ({ name })) },
  });
  const page = (nodes: ReturnType<typeof node>[] = [], hasNextPage = false, endCursor: string | null = null) =>
    data({ issues: { nodes, pageInfo: { hasNextPage, endCursor } } });

  it.each([
    ["canceled", ["AI-Needs-Human"], undefined, undefined],
    ["completed", ["Ready for Review"], "merged", undefined],
    ["started", ["AI-Working", "AI-Needs-Human", "Ready for Review"], "pr-ready", "Ready for Review"],
    ["started", ["AI-Working", "Ready for Review"], "pr-ready", "Ready for Review"],
    ["started", ["Plan-Complete", "AI-Working"], "implementing", "AI-Working"],
    ["started", ["AI-Planning", "Plan-Complete"], "plan-approved", "Plan-Complete"],
    ["started", ["AI-Planning"], "planning", "AI-Planning"],
    ["started", ["AI-Implement"], "ready", "AI-Implement"],
  ] as const)("normalizes %s with %j", async (type, names, state, first) => {
    const labels = ["other", ...names, "last"];
    linear(page([node(type, labels)]), page());
    const result = await new LinearProvider({ linearWorkspaceUrl: "https://linear.app/acme" }).listIssueStatuses(mapping);
    if (!state) {
      expect(result).toEqual([]);
      expect(result[0]?.state).toBeUndefined();
      expect(result[0]?.labels[0]).toBeUndefined();
      expect(result[0]?.phase).toBeUndefined();
      return;
    }
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ id: "uuid", identifier: "ENG-1", title: "Status",
      url: "https://linear.app/acme/issue/ENG-1", state, phase: null,
      workflowState: "Workflow", updatedAt: Date.parse("2026-01-01T12:00:00Z") });
    expect(result[0].labels[0]).toBe(first);
    expect(result[0].labels).toEqual(first ? [first, ...labels.filter(l => l !== first)] : []);
  });

  it("filters both reads by team and live pickup, with a seven-day completedAt window", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-01-10T00:00:00Z"));
    const setting = vi.spyOn(settings, "getLinearPickupLabel").mockReturnValue("First");
    const fake = linear(page(), page(), page(), page());
    const provider = new LinearProvider({});
    await provider.listIssueStatuses(mapping);
    setting.mockReturnValue("Second");
    await provider.listIssueStatuses(mapping);
    fake.calls.forEach((call, i) => {
      const { query, variables: vars } = JSON.parse(call.body);
      expect(query).toContain("team: { key: { eq: $teamKey } }");
      expect(query).toContain("labels: { name: { eq: $label } }");
      expect(query).toContain("id identifier title updatedAt state { name type } labels { nodes { name } }");
      expect(query).not.toMatch(/\burl\b/);
      expect(vars).toEqual({ teamKey: "ENG", label: i < 2 ? "First" : "Second", first: 100, after: null,
        ...(i % 2 ? { since: new Date(Date.now() - ISSUE_STATUS_RECENT_MS).toISOString() } : {}) });
      expect(query).toContain(i % 2 ? "completedAt: { gte: $since }" : 'state: { type: { nin: ["completed", "canceled", "duplicate"] } }');
    });
  });

  it.each([false, true])("omits duplicate issues from either query (recent=%s)", async recent => {
    const duplicate = page([node("duplicate", ["AI-Implement", "AI-Planning"])]);
    linear(...(recent ? [page(), duplicate] : [duplicate, page()]));
    expect(await new LinearProvider({}).listIssueStatuses(mapping)).toEqual([]);
  });

  it("traverses both queries and deduplicates overlapping ids", async () => {
    const fake = linear(page([node()], true, "a"), page([node("started", undefined, "second")]),
      page([node()], true, "b"), page([node("completed", undefined, "third")]));
    const result = await new LinearProvider({}).listIssueStatuses(mapping);
    expect(result.map(r => r.id)).toEqual(["uuid", "second", "third"]);
    expect(fake.calls.map((_, i) => variables(fake, i).after)).toEqual([null, "a", null, "b"]);
  });

  it.each([false, true])("accepts exactly 20 pages (recent=%s)", async recent => {
    const pages = Array.from({ length: 20 }, (_, i) => page([node("started", undefined, String(i))], i < 19, String(i)));
    linear(...(recent ? [page(), ...pages] : [...pages, page()]));
    expect(await new LinearProvider({}).listIssueStatuses(mapping)).toHaveLength(20);
  });

  it.each([false, true])("rejects a 21-page result without returning partial data (recent=%s)", async recent => {
    const pages = Array.from({ length: 21 }, (_, i) => page([node()], true, String(i)));
    const fake = linear(...(recent ? [page(), ...pages] : pages));
    await expect(new LinearProvider({}).listIssueStatuses(mapping)).rejects.toThrow(/exceeded 20 pages/);
    expect(fake.calls).toHaveLength(recent ? 21 : 20);
  });

  it("rejects a GraphQL failure after a successful page", async () => {
    linear(page([node()], true, "next"), { json: { errors: [{ message: "bad" }] } });
    await expect(new LinearProvider({}).listIssueStatuses(mapping)).rejects.toThrow(/GraphQL error/);
  });

  it("rejects a next page with no cursor", async () => {
    linear(page([node()], true));
    await expect(new LinearProvider({}).listIssueStatuses(mapping)).rejects.toThrow(/cursor/);
  });

  it.each(["auth", "team"])("rejects missing %s before fetching", async missing => {
    const fake = linear();
    const provider = new LinearProvider({});
    if (missing === "auth") __resetLinearAuthForTest();
    await expect(provider.listIssueStatuses(missing === "team" ? makeMapping({ teamKey: "" }) : mapping))
      .rejects.toBeInstanceOf(TrackerUnavailableError);
    expect(fake.calls).toHaveLength(0);
  });
});

runPrClosedUnmergedContract("LinearProvider", async (terminal) => {
  const fake = linear(
    data({ issue: { state: { type: terminal ? "completed" : "started" }, team: { key: "ENG" }, labels: { nodes: [{ id: "review", name: "Ready for Review" }, { id: "plan", name: "Plan-Complete" }, { id: "bug", name: "bug" }] } } }),
    ...(terminal ? [] : [data({ teams: { nodes: [{ id: "team", key: "ENG" }] } }),
      data({ workflowStates: { nodes: [{ id: "other", name: "Rejected", type: "canceled" }, { id: "cancel", name: "cAnCeLlEd", type: "canceled" }] } }),
      data({ commentCreate: { success: true } }), data({ issueUpdate: { success: true } })]),
  );
  return { provider: new LinearProvider({}), issueId: "i", scopeKey: "ENG", restartSentence: "To run it again, move the issue back to Todo.",
    verify: async (terminal, comment) => {
      expect(fake.calls).toHaveLength(terminal ? 1 : 5);
      if (!terminal) {
        expect(variables(fake, 4)).toEqual({ issueId: "i", input: { stateId: "cancel", removedLabelIds: ["review"] } });
        expect(variables(fake, 3)).toEqual({ issueId: "i", body: comment });
      }
    } };
});
describe("LinearProvider unmerged close state lookup", () => {
  it("does not cancel before the explanation comment succeeds", async () => {
    const fake = linear(
      data({ issue: { state: { type: "started" }, team: { key: "ENG" }, labels: { nodes: [] } } }),
      data({ teams: { nodes: [{ id: "team", key: "ENG" }] } }),
      data({ workflowStates: { nodes: [{ id: "cancel", name: "Canceled", type: "canceled" }] } }),
      { json: { errors: [{ message: "comment unavailable" }] } },
      data({ issue: { state: { type: "started" }, team: { key: "ENG" }, labels: { nodes: [] } } }),
      data({ commentCreate: { success: true } }), data({ issueUpdate: { success: true } }),
    );
    const provider = new LinearProvider({});
    await expect(provider.markPrClosedUnmerged("i", "ENG", "url")).rejects.toThrow();
    expect(JSON.parse(fake.calls[3].body).query).toContain("commentCreate");
    expect(fake.calls.some(call => JSON.parse(call.body).query.includes("issueUpdate"))).toBe(false);
    await expect(provider.markPrClosedUnmerged("i", "ENG", "url")).resolves.toBe(true);
    expect(JSON.parse(fake.calls[5].body).query).toContain("commentCreate");
    expect(JSON.parse(fake.calls[6].body).query).toContain("issueUpdate");
  });

  it.each(["canceled", "completed", "duplicate"])("does not write to %s issues", async (type) => {
    const fake = linear(data({ issue: { state: { type }, team: { key: "ENG" }, labels: { nodes: [{ id: "r", name: "Ready for Review" }] } } }));
    expect(await new LinearProvider({}).markPrClosedUnmerged("i", "ENG", "url")).toBe(false);
    expect(fake.calls).toHaveLength(1);
  });
  it.each(["Canceled", "CANCELED", "Rejected", ""])("selects canceled state %s or rejects missing state", async (name) => {
    const fake = linear(data({ issue: { state: { type: "started" }, team: { key: "ENG" }, labels: { nodes: [] } } }),
      data({ teams: { nodes: [{ id: "team", key: "ENG" }] } }),
      data({ workflowStates: { nodes: name ? [
        ...(name.toLowerCase() === "canceled" ? [{ id: "other", name: "Rejected", type: "canceled" }] : []),
        { id: "cancel", name, type: "canceled" },
        { id: "last", name: "Archived", type: "canceled" },
      ] : [] } }),
      data({ commentCreate: { success: true } }), data({ issueUpdate: { success: true } }));
    const result = new LinearProvider({}).markPrClosedUnmerged("i", "ENG", "url");
    if (!name) {
      await expect(result).rejects.toThrow('No "canceled" workflow state');
      expect(fake.calls).toHaveLength(3);
    }
    else { expect(await result).toBe(true); expect(variables(fake, 4).input.stateId).toBe("cancel"); }
  });
});
