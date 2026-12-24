import { STAGE_NAMES, type StageName } from "../../agent-config.js";
import { randomUUID } from "node:crypto";
import * as restate from "@restatedev/restate-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assignModelAbTestRow, modelAbTest, type ModelAbTestRow } from "../../restate/model-ab-test.js";
import { orchestratorTools } from "../../restate/tools.js";
import { getDb } from "../../dedup.js";
import { initMappingsTable, upsertMapping } from "../../config.js";
import { initKeyBindingsTable } from "../../key-bindings.js";
import * as profiles from "../../agent-config-store.js";
import { acquire, releaseByDispatchId } from "../../dispatch-admission.js";
import { prepareManagedDispatch } from "../../managed-dispatch-auth.js";
import { getModelAuthRuntime, __resetModelAuthRuntimeForTests } from "../../model-auth-runtime.js";
import { makeMapping } from "../helpers/builders.js";
import { VARIANTS, callObject, callService, setObjectStates, startVariants, stopAll, type RestateEnvironment } from "./harness.js";

// `setEvery` is ingressPrivate: this forwarder plays the tools service's part for object-level checks.
const modelAbTestPrivateCaller = restate.service({
  name: "ModelAbTestPrivateCaller",
  handlers: {
    setEvery: async (ctx: restate.Context, body: { project: string; value: unknown }): Promise<unknown> => ctx.genericCall({
      service: "ModelAbTest", method: "setEvery", key: body.project, parameter: body.value,
      inputSerde: restate.serde.json, outputSerde: restate.serde.json,
    }),
  },
});

interface ToolResult { content: Array<{ type: string; text: string }>; isError?: boolean }
interface ShareAnswer {
  every: number;
  stages: { planning: number; implementation: number; review: number };
}
const USER = { kind: "human", email: "user@example.com", role: "user" };
const ADMIN = { ...USER, role: "admin" };

describe("ModelAbTest project assignments", () => {
  let environments: Map<string, RestateEnvironment>;
  beforeAll(async () => {
    initMappingsTable();
    environments = await startVariants([modelAbTest, orchestratorTools, modelAbTestPrivateCaller]);
  }, 60_000);
  afterAll(async () => { await stopAll(environments); });

  for (const [variant] of VARIANTS) describe(variant, () => {
    const env = () => environments.get(variant)!;
    const assign = (project: string, issueId: string, stage: StageName, stagesUnderTest: StageName[] = [stage]) =>
      callObject<ModelAbTestRow>(env().baseUrl(), "ModelAbTest", project, "assign", { issueId, stage, stagesUnderTest });
    const invoke = (name: string, caller: typeof USER, args: unknown) =>
      callService<ToolResult>(env().baseUrl(), "orchestratorTools", name, { caller, args });
    const map = (teamKey: string) => upsertMapping(teamKey, makeMapping());

    it("alternates ten sequential issues in strict turn", async () => {
      const project = randomUUID();
      const rows = [];
      for (let i = 0; i < 10; i++) rows.push(await assign(project, String(i), "implementation"));
      expect(rows).toEqual(Array.from({ length: 10 }, (_, i) => i % 2 === 0 ? "first" : "second"));
    });

    it("keeps an issue's row without consuming another turn or colliding with the counter", async () => {
      const project = randomUUID();
      expect(await assign(project, "turn", "implementation")).toBe("first");
      expect(await assign(project, "turn", "implementation")).toBe("first");
      expect(await assign(project, "next", "implementation")).toBe("second");
      expect(await assign(project, "next", "implementation")).toBe("second");
      expect(await assign(project, "issue:turn", "implementation")).toBe("first");
    });

    it("serializes ten concurrent assignments into five of each row", async () => {
      const project = randomUUID();
      const rows = await Promise.all(Array.from({ length: 10 }, (_, i) => assign(project, String(i), "implementation")));
      expect(rows.filter(row => row === "first")).toHaveLength(5);
      expect(rows.filter(row => row === "second")).toHaveLength(5);
    });

    it("keeps projects' turns independent, including the same issue id", async () => {
      const first = randomUUID();
      const second = randomUUID();
      expect(await assign(first, "same", "implementation")).toBe("first");
      expect(await assign(first, "other", "implementation")).toBe("second");
      expect(await assign(second, "same", "implementation")).toBe("first");
      expect(await assign(second, "other", "implementation")).toBe("second");
    });

    it("shares four mixes across planning and implementation and advances only once per issue", async () => {
      const project = randomUUID();
      const active: StageName[] = ["implementation", "planning"];
      const rows = [];
      for (let i = 0; i < 4; i++) {
        const issue = String(i);
        const planning = await assign(project, issue, "planning", active);
        rows.push([await assign(project, issue, "implementation", active), planning]);
        expect(await assign(project, issue, "planning", active)).toBe(planning);
      }
      expect(rows).toEqual([["first", "first"], ["second", "first"], ["first", "second"], ["second", "second"]]);
      // The counter advanced once per issue: the fifth issue's mix is 4, so review's bit 2 is set.
      expect(await assign(project, "fifth", "review", ["implementation", "planning", "review"])).toBe("second");
    });

    it("keeps each stage's assigned row when the stages under test change", async () => {
      const project = randomUUID();
      expect(await assign(project, "zero", "planning", ["planning"])).toBe("first");
      // Mix 1 assigned while planning alone is under test reads bit 0: second.
      expect(await assign(project, "one", "planning", ["planning"])).toBe("second");
      // Enabling implementation moves planning's position, but its stored row answers.
      expect(await assign(project, "one", "planning", ["implementation", "planning"])).toBe("second");
      // Disabling planning again also leaves the stored row alone.
      expect(await assign(project, "one", "planning", ["planning"])).toBe("second");

      // The same issue gets implementation once; enabling/disabling planning does not change it.
      const implementation = await assign(project, "one", "implementation", ["implementation", "planning"]);
      expect(await assign(project, "one", "implementation", ["implementation"])).toBe(implementation);
      expect(await assign(project, "one", "implementation", ["implementation", "planning"])).toBe(implementation);
    });

    it("freezes a mix stored before per-issue rows at its old fixed-bit rows", async () => {
      const project = randomUUID();
      // A mix written by the fixed-bit implementation: implementation bit 0, planning bit 1, review bit 2.
      await setObjectStates(env().adminAPIBaseUrl(), "ModelAbTest", project, { "mix:existing": 6, turn: 7 });
      expect(await assign(project, "existing", "implementation", ["implementation", "planning"])).toBe("first");
      // Position-based assignment with planning alone would read bit 0 (first); the stored mix keeps bit 1 (second).
      expect(await assign(project, "existing", "planning", ["planning"])).toBe("second");
      expect(await assign(project, "existing", "review", ["planning", "review"])).toBe("second");
      // A later issue still takes the next turn from the counter, unaffected by the migrated record.
      expect(await assign(project, "next", "planning", ["planning"])).toBe("second");
    });

    it("gives eight issues all eight three-stage mixes", async () => {
      const project = randomUUID();
      const active: StageName[] = ["implementation", "planning", "review"];
      const rows = [];
      for (let mix = 0; mix < 8; mix++) {
        const row = [];
        for (const stage of STAGE_NAMES) row.push(await assign(project, String(mix), stage, active));
        expect(row).toEqual([mix & 2 ? "second" : "first", mix & 1 ? "second" : "first", mix & 4 ? "second" : "first"]);
        rows.push(row.join("/"));
      }
      expect(new Set(rows).size).toBe(8);
    });

    it("defaults old wire inputs to implementation", async () => {
      const project = randomUUID();
      await assign(project, "zero", "planning");
      expect(await callObject<ModelAbTestRow>(env().baseUrl(), "ModelAbTest", project, "assign", { issueId: "one" })).toBe("second");
      // The same mix (1) read by a lone planning stage's lowest bit is also the second row.
      expect(await assign(project, "one", "planning")).toBe("second");
    });

    it("returns rows through the real ingress client and forwards replacement fetch", async () => {
      const project = randomUUID();
      const requests: string[] = [];
      const fetchImpl: typeof fetch = async (input, init) => {
        requests.push(String(input));
        return fetch(input, init);
      };
      const deps = { baseUrl: env().baseUrl(), fetchImpl };
      expect(await assignModelAbTestRow(project, "one", "implementation", ["implementation"], deps)).toBe("first");
      expect(await assignModelAbTestRow(project, "two", "implementation", ["implementation"], deps)).toBe("second");
      expect(requests).toHaveLength(2);
      expect(requests.every(url => url.startsWith(`${deps.baseUrl}/ModelAbTest/`))).toBe(true);
    });

    it("saves every 3 mid-sequence, keeps assigned rows, and gives the next four issues one second each", async () => {
      const project = randomUUID();
      map(project);
      const active: StageName[] = ["implementation", "planning", "review"];
      const assignAll = async (issueId: string) => {
        const rows: ModelAbTestRow[] = [];
        for (const stage of active) rows.push(await assign(project, issueId, stage, active));
        return rows;
      };
      expect(await assignAll("i0")).toEqual(["first", "first", "first"]);
      expect(await assignAll("i1")).toEqual(["second", "first", "first"]);

      const saved = await invoke("set_ab_test_share", ADMIN, { teamKey: project, every: 3 });
      expect(saved.isError).not.toBe(true);
      expect(JSON.parse(saved.content[0].text)).toEqual({
        teamKey: project,
        every: 3,
        stages: { planning: 3, implementation: 3, review: 3 },
      });

      // Issues that already have rows keep them after the save.
      expect(await assignAll("i0")).toEqual(["first", "first", "first"]);
      expect(await assignAll("i1")).toEqual(["second", "first", "first"]);

      // The next four new issues take mixes 2, 3, 4 and 5: each issue has one second, and
      // each stage has one second across turns 3 to 5. The turn advances once per issue.
      const next: ModelAbTestRow[][] = [];
      for (const issueId of ["n0", "n1", "n2", "n3"]) next.push(await assignAll(issueId));
      expect(next).toEqual([
        ["second", "first", "first"],
        ["second", "first", "first"],
        ["first", "first", "second"],
        ["first", "second", "first"],
      ]);
      for (const rows of next) expect(rows.filter(row => row === "second")).toHaveLength(1);
      for (const index of [0, 1, 2]) {
        expect(next.slice(1).map(rows => rows[index]).filter(row => row === "second")).toHaveLength(1);
      }
      // Repeat calls stay on their stored rows.
      expect(await assignAll("n1")).toEqual(["second", "first", "first"]);
      expect(await assignAll("n2")).toEqual(["first", "first", "second"]);
      expect(await assignAll("n3")).toEqual(["first", "second", "first"]);
    });

    it("ignores every for a frozen mix and a legacy row", async () => {
      const project = randomUUID();
      map(project);
      await setObjectStates(env().adminAPIBaseUrl(), "ModelAbTest", project, {
        "mix:existing": 6, turn: 7, "issue:legacy": "second",
      });
      const saved = await invoke("set_ab_test_share", ADMIN, { teamKey: project, every: 10 });
      expect(JSON.parse(saved.content[0].text)).toEqual({
        teamKey: project,
        every: 10,
        stages: { planning: 10, implementation: 10, review: 10 },
      });
      expect(await assign(project, "existing", "implementation", ["implementation", "planning"])).toBe("first");
      expect(await assign(project, "existing", "planning", ["planning"])).toBe("second");
      expect(await assign(project, "existing", "review", ["planning", "review"])).toBe("second");
      expect(await assign(project, "legacy", "planning", ["planning"])).toBe("second");
      // A later new issue takes turn 7 under the new rule: (7 + 0 - 0) % 10 is 7, not 9, so first.
      expect(await assign(project, "next", "planning", ["planning"])).toBe("first");
    });

    it("reads and saves the share through the tools and refuses invalid or unknown calls", async () => {
      const teamKey = `share-${randomUUID()}`;
      map(teamKey);
      const share = async () => JSON.parse((await invoke("get_ab_test_share", USER, { teamKey })).content[0].text);
      const getEvery = () => callObject<number>(env().baseUrl(), "ModelAbTest", teamKey, "getEvery", undefined);
      expect(await share()).toEqual({ teamKey, every: 2, stages: { planning: 2, implementation: 2, review: 2 } });
      expect(await getEvery()).toBe(2);

      const saved = await invoke("set_ab_test_share", ADMIN, { teamKey, every: 4 });
      expect(saved.isError).not.toBe(true);
      expect(JSON.parse(saved.content[0].text)).toEqual({
        teamKey, every: 4, stages: { planning: 4, implementation: 4, review: 4 },
      });
      expect(await share()).toEqual({ teamKey, every: 4, stages: { planning: 4, implementation: 4, review: 4 } });
      expect(await getEvery()).toBe(4);

      // A save with a stage keeps the project number as `every` and changes only that stage.
      const staged = await invoke("set_ab_test_share", ADMIN, { teamKey, every: 5, stage: "review" });
      expect(staged.isError).not.toBe(true);
      expect(JSON.parse(staged.content[0].text)).toEqual({
        teamKey, every: 4, stages: { planning: 4, implementation: 4, review: 5 },
      });
      expect(await share()).toEqual({ teamKey, every: 4, stages: { planning: 4, implementation: 4, review: 5 } });
      expect(await getEvery()).toBe(4);

      for (const every of [1, 11, 2.5]) {
        await expect(invoke("set_ab_test_share", ADMIN, { teamKey, every })).rejects.toThrow(/400/);
        expect(await share()).toEqual({ teamKey, every: 4, stages: { planning: 4, implementation: 4, review: 5 } });
      }
      await expect(invoke("set_ab_test_share", ADMIN, { teamKey, every: 4, stage: "unknown" })).rejects.toThrow(/400/);
      expect(await share()).toEqual({ teamKey, every: 4, stages: { planning: 4, implementation: 4, review: 5 } });

      const unknown = `unknown-${randomUUID()}`;
      expect(await invoke("get_ab_test_share", USER, { teamKey: unknown }))
        .toEqual({
          isError: true,
          structuredContent: { refused: { status: 404, error: "mapping-not-found" } },
          content: [{ type: "text", text: "mapping-not-found" }],
        });
      expect(await invoke("set_ab_test_share", ADMIN, { teamKey: unknown, every: 3 }))
        .toEqual({
          isError: true,
          structuredContent: { refused: { status: 404, error: "mapping-not-found" } },
          content: [{ type: "text", text: "mapping-not-found" }],
        });

      const refused = await invoke("set_ab_test_share", USER, { teamKey, every: 3 });
      expect(refused.isError).toBe(true);
      expect(await share()).toEqual({ teamKey, every: 4, stages: { planning: 4, implementation: 4, review: 5 } });
    });

    it("answers the project number for each stage, and 2 when nothing is stored", async () => {
      const shares = (project: string) =>
        callObject<ShareAnswer>(env().baseUrl(), "ModelAbTest", project, "getShares", undefined);
      expect(await shares(randomUUID()))
        .toEqual({ every: 2, stages: { planning: 2, implementation: 2, review: 2 } });
      const stored = randomUUID();
      await setObjectStates(env().adminAPIBaseUrl(), "ModelAbTest", stored, { every: 7 });
      expect(await shares(stored))
        .toEqual({ every: 7, stages: { planning: 7, implementation: 7, review: 7 } });
    });

    it("a stage save changes only that stage and a save with no stage sets all three", async () => {
      const project = randomUUID();
      map(project);
      const share = async () => JSON.parse((await invoke("get_ab_test_share", USER, { teamKey: project })).content[0].text);
      await invoke("set_ab_test_share", ADMIN, { teamKey: project, every: 4 });
      // A second stage save keeps the first stage's number and the project number.
      await invoke("set_ab_test_share", ADMIN, { teamKey: project, every: 6, stage: "planning" });
      expect(await share()).toEqual({
        teamKey: project, every: 4, stages: { planning: 6, implementation: 4, review: 4 },
      });
      await invoke("set_ab_test_share", ADMIN, { teamKey: project, every: 8, stage: "implementation" });
      expect(await share()).toEqual({
        teamKey: project, every: 4, stages: { planning: 6, implementation: 8, review: 4 },
      });
      // A save with no stage clears the per-stage numbers and sets all three to the project number.
      const all = await invoke("set_ab_test_share", ADMIN, { teamKey: project, every: 3 });
      expect(JSON.parse(all.content[0].text)).toEqual({
        teamKey: project, every: 3, stages: { planning: 3, implementation: 3, review: 3 },
      });
      expect(await share()).toEqual({
        teamKey: project, every: 3, stages: { planning: 3, implementation: 3, review: 3 },
      });
    });

    it("a stage save moves no issue that has a row and the next new issue uses the new number", async () => {
      const project = randomUUID();
      map(project);
      const active: StageName[] = ["implementation", "planning"];
      // Turn 0 under the default number 2: planning's bit 1 is first.
      expect(await assign(project, "old", "planning", active)).toBe("first");
      await invoke("set_ab_test_share", ADMIN, { teamKey: project, every: 10, stage: "planning" });
      // The issue that already has a row keeps it.
      expect(await assign(project, "old", "planning", active)).toBe("first");
      // Advance the counter to turn 8, where planning's number 2 is first and 10 is second.
      for (let i = 1; i <= 7; i++) await assign(project, `filler-${i}`, "implementation");
      expect(await assign(project, "new", "planning", active)).toBe("second");
    });

    it("refuses invalid values in the object and blocks direct ingress to setEvery", async () => {
      const project = randomUUID();
      const getEvery = () => callObject<number>(env().baseUrl(), "ModelAbTest", project, "getEvery", undefined);
      const shares = () => callObject<ShareAnswer>(env().baseUrl(), "ModelAbTest", project, "getShares", undefined);
      const setEvery = (value: unknown) =>
        callService<ShareAnswer>(env().baseUrl(), "ModelAbTestPrivateCaller", "setEvery", { project, value });

      // A valid body still cannot reach the handler directly: it stays ingress-private.
      const direct = await fetch(`${env().baseUrl()}/ModelAbTest/${project}/setEvery`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ every: 3 }),
      });
      expect(direct.status).toBe(400);
      expect(await getEvery()).toBe(2);

      expect(await setEvery({ every: 5 }))
        .toEqual({ every: 5, stages: { planning: 5, implementation: 5, review: 5 } });
      expect(await getEvery()).toBe(5);
      for (const every of [1, 11, 2.5, "3"]) {
        await expect(setEvery({ every })).rejects.toThrow(/400.*Expected a whole number from 2 to 10/);
        expect(await shares()).toEqual({ every: 5, stages: { planning: 5, implementation: 5, review: 5 } });
      }
      // An old bare-number call is refused too, with the same text, and changes nothing.
      await expect(setEvery(3)).rejects.toThrow(/400.*Expected a whole number from 2 to 10/);
      // An unknown stage is refused, and changes nothing.
      await expect(setEvery({ every: 4, stage: "unknown" }))
        .rejects.toThrow(/400.*Expected a stage of planning, implementation or review/);
      expect(await shares()).toEqual({ every: 5, stages: { planning: 5, implementation: 5, review: 5 } });
      expect(await getEvery()).toBe(5);
    });
  });
});

describe("dispatch assigns the stage under test through the real ModelAbTest", () => {
  let environment: RestateEnvironment;
  beforeAll(async () => { environment = (await startVariants([modelAbTest])).get("strict")!; }, 60_000);
  afterAll(async () => { await environment?.stop(); });

  function stored(dispatchId: string) {
    const row = getDb().prepare("SELECT resolved_config_json FROM run_agent_config_snapshots WHERE dispatch_id = ?")
      .get(dispatchId) as { resolved_config_json: string } | undefined;
    if (!row) throw new Error(`no stored record for ${dispatchId}`);
    return JSON.parse(row.resolved_config_json);
  }

  /** A real managed dispatch with only the external transport seams replaced. */
  async function dispatch(project: string, dispatchId: string, kind: "planning" | "implementation", issueId = `issue-${dispatchId}`) {
    expect(acquire({
      dispatchId, mappingKey: project, backend: "github-actions", cap: 10,
      lifecycleOwner: { kind: "legacy" }, kind,
      scope: { kind: "issue", issueScope: project, issueId },
    }).ok).toBe(true);
    __resetModelAuthRuntimeForTests();
    const runtime = getModelAuthRuntime({ githubAppId: "1", githubAppPrivateKey: "synthetic", sessionImage: "synthetic" });
    runtime.assignModelAbTestRow = (projectKey, issueId, stage, stagesUnderTest) =>
      assignModelAbTestRow(projectKey, issueId, stage, stagesUnderTest, { baseUrl: environment.baseUrl() });
    // The production reader targets RESTATE_INGRESS_BASE_URL, not this test server. The real object read is
    // covered by model-settings.restate.test.ts; an empty map leaves every run config assertion unchanged.
    runtime.readModelSettings = async () => ({});
    runtime.preparationDeps = () => ({
      ownership: runtime.ownership,
      credentials: { ...runtime.credentials, resolveProtectedSecret: ref => ref.startsWith("model-account:ab-p") ? "synthetic-ab-key" : null },
      readDefaultBranchWorkflows: async (_repository, paths) => Object.fromEntries(paths.map(path =>
        [path, path === ".github/workflows/claude-implement.yml" ? [
          "# ai-implement-capability: stage-agent-config-v1",
          "# ai-implement-capability: stage-agent-launch-context-v1",
        ].join("\n") : null])),
      checkRunnerCapability: async () => true,
    });
    return prepareManagedDispatch({ dispatchId, projectKey: project, backend: "local-docker", owner: "acme", repo: "app",
      workflowFile: "claude-implement.yml" }, runtime);
  }

  it("alternates four planning issues first, second, first, second, then leaves implementation alone", async () => {
    const store = profiles;
    getDb();
    initMappingsTable();
    initKeyBindingsTable();
    store.saveAccountProfileRevision({ profileId: "ab-p1", identity: "P1", revision: 1, agent: "claude", provider: "anthropic", authMode: "anthropic-api-key", metadata: { credentialRef: "model-account:ab-p1" } });
    store.saveAccountProfileRevision({ profileId: "ab-p2", identity: "P2", revision: 1, agent: "claude", provider: "anthropic", authMode: "anthropic-api-key", metadata: { credentialRef: "model-account:ab-p2" } });
    const planning = { invocationTimeoutMs: 60_000, accounts: [
      { accountProfileId: "ab-p1", model: "first-model" }, { accountProfileId: "ab-p2", model: "second-model" },
    ] };
    store.setOrchestratorDefaults({ version: 1, mode: "configured", stages: {
      planning,
      implementation: { ...planning, accounts: [{ accountProfileId: "ab-p1", model: "impl-first" }, { accountProfileId: "ab-p2", model: "impl-second" }] },
      review: planning,
    } });
    const project = `ab-${randomUUID()}`;
    store.setProjectConfigured(project, true);
    store.setProjectStageConfig(project, { version: 1, mode: "configured", stages: { planning: { abTest: true } } });

    const first = await dispatch(project, "plan-1", "planning");
    const second = await dispatch(project, "plan-2", "planning");
    const third = await dispatch(project, "plan-3", "planning");
    const fourth = await dispatch(project, "plan-4", "planning");
    if (third.kind !== "launch" || fourth.kind !== "launch") throw new Error("expected managed planning launches");
    if (first.kind !== "launch" || second.kind !== "launch") throw new Error("expected managed planning launches");
    expect(stored("plan-1").abTests[0]).toMatchObject({ stage: "planning", row: "first" });
    expect(stored("plan-2").abTests[0]).toMatchObject({ stage: "planning", row: "second" });
    expect(stored("plan-3").abTests[0]).toMatchObject({ stage: "planning", row: "first" });
    expect(stored("plan-4").abTests[0]).toMatchObject({ stage: "planning", row: "second" });
    expect(second.snapshot.stages.planning).toMatchObject({ accountProfileId: "ab-p2", model: "second-model" });
    expect(stored("plan-2").selection.planning.chosen).toBe(1);
    expect(third.snapshot.stages.planning.agent).toBe(first.snapshot.stages.planning.agent);
    expect(third.snapshot.stages.planning.invocationTimeoutMs).toBe(first.snapshot.stages.planning.invocationTimeoutMs);
    expect(third.snapshot.sources.planning).toEqual(first.snapshot.sources.planning);

    // The same tracker issues now dispatch implementation, which must not ask for a row.
    expect(releaseByDispatchId("plan-1", "finalized").status).toBe("released");
    expect(releaseByDispatchId("plan-2", "finalized").status).toBe("released");
    const impl1 = await dispatch(project, "impl-1", "implementation", "issue-plan-1");
    const impl2 = await dispatch(project, "impl-2", "implementation", "issue-plan-2");
    if (impl1.kind !== "launch" || impl2.kind !== "launch") throw new Error("expected managed implementation launches");
    expect(stored("impl-1")).not.toHaveProperty("abTests");
    expect(stored("impl-2")).not.toHaveProperty("abTests");
    expect(impl1.snapshot.stages.implementation).toMatchObject({ accountProfileId: "ab-p1", model: "impl-first" });
    expect(impl2.snapshot.stages.implementation).toMatchObject({ accountProfileId: "ab-p1", model: "impl-first" });
    expect(stored("impl-1").selection.implementation ?? { chosen: 0 }).toMatchObject({ chosen: 0 });
    expect(stored("impl-2").selection.implementation ?? { chosen: 0 }).toMatchObject({ chosen: 0 });
  });

  it("gives eight issues every planning, implementation and review mix across two dispatches", async () => {
    const store = profiles;
    getDb();
    initMappingsTable();
    initKeyBindingsTable();
    for (const profileId of ["ab-p3", "ab-p4"]) {
      store.saveAccountProfileRevision({ profileId, identity: profileId, revision: 1, agent: "claude", provider: "anthropic",
        authMode: "anthropic-api-key", metadata: { credentialRef: `model-account:${profileId}` } });
    }
    const accounts = [
      { accountProfileId: "ab-p3", model: "first-model" },
      { accountProfileId: "ab-p4", model: "second-model" },
    ];
    store.setOrchestratorDefaults({ version: 1, mode: "configured", stages: {
      planning: { invocationTimeoutMs: 60_000, accounts },
      implementation: { invocationTimeoutMs: 60_000, accounts },
      review: { invocationTimeoutMs: 60_000, accounts },
    } });
    const project = `all-three-${randomUUID()}`;
    store.setProjectConfigured(project, true);
    store.setProjectStageConfig(project, { version: 1, mode: "configured", stages: {
      planning: { abTest: true }, implementation: { abTest: true }, review: { abTest: true },
    } });

    const mixes: string[] = [];
    for (let i = 0; i < 8; i++) {
      const issueId = `issue-${i}`;
      const plan = await dispatch(project, `all3-plan-${i}`, "planning", issueId);
      if (plan.kind !== "launch") throw new Error("expected managed planning launch");
      // A planning dispatch stores only the planning stage, even with all three under test.
      const planRecords = stored(`all3-plan-${i}`).abTests;
      expect(planRecords).toHaveLength(1);
      expect(planRecords[0]).toMatchObject({ stage: "planning", issueId });
      // The same tracker issue must be released before its implementation dispatch can admit.
      expect(releaseByDispatchId(`all3-plan-${i}`, "finalized").status).toBe("released");

      const impl = await dispatch(project, `all3-impl-${i}`, "implementation", issueId);
      if (impl.kind !== "launch") throw new Error("expected managed implementation launch");
      // An implementation dispatch stores exactly implementation and review, both for the same issue.
      const implRecords = stored(`all3-impl-${i}`).abTests;
      expect(implRecords).toHaveLength(2);
      expect(implRecords[0]).toMatchObject({ stage: "implementation", issueId });
      expect(implRecords[1]).toMatchObject({ stage: "review", issueId });
      // Each stage's model follows its own assigned row, so a review on row 1 uses the
      // row-1 model. Mix uniqueness alone does not prove that.
      const modelForRow = (row: "first" | "second") => row === "first" ? "first-model" : "second-model";
      expect(plan.snapshot.stages.planning.model).toBe(modelForRow(planRecords[0].row));
      expect(impl.snapshot.stages.implementation.model).toBe(modelForRow(implRecords[0].row));
      expect(impl.snapshot.stages.review.model).toBe(modelForRow(implRecords[1].row));
      expect(stored(`all3-impl-${i}`).selection.review.chosen).toBe(implRecords[1].row === "first" ? 0 : 1);
      mixes.push([planRecords[0].row, implRecords[0].row, implRecords[1].row].join("/"));
    }
    // Every issue's mix is one bit per stage, and eight issues cover all eight mixes.
    expect(new Set(mixes).size).toBe(8);
    expect(stored("all3-plan-2").selection.planning.chosen).toBe(1);
    expect(stored("all3-impl-1").selection.implementation.chosen).toBe(1);
  });
});
