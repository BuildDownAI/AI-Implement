import { describe, expect, it } from "vitest";
import { STAGE_NAMES, type StageName } from "../agent-config.js";
import { abTestRowFor, resolveAbTestAssignment } from "../restate/model-ab-test.js";

describe("abTestRowFor", () => {
  it.each(STAGE_NAMES)("preserves a legacy second row for %s", stage => {
    expect(abTestRowFor({ legacy: "second" }, stage)).toBe("second");
  });

  it("uses each stage's position among the stages under test", () => {
    const active: StageName[] = ["implementation", "planning", "review"];
    expect(active.map(stage => abTestRowFor({ mix: 6 }, stage, active)))
      .toEqual(["first", "second", "second"]);
  });

  it.each(STAGE_NAMES)("alternates every issue when %s is the only stage under test", stage => {
    expect([0, 1, 2, 3, 4, 5].map(mix => abTestRowFor({ mix }, stage, [stage])))
      .toEqual(["first", "second", "first", "second", "first", "second"]);
  });

  it("defaults to treating the named stage as the only one under test", () => {
    expect([0, 1, 2].map(mix => abTestRowFor({ mix }, "planning"))).toEqual(["first", "second", "first"]);
  });

  it.each(STAGE_NAMES)("treats mix zero as first for %s", stage => {
    expect(abTestRowFor({ mix: 0 }, stage, [stage])).toBe("first");
  });
});

describe("resolveAbTestAssignment", () => {
  it("assigns every active stage for a new issue and allocates its mix once", () => {
    const active: StageName[] = ["implementation", "planning"];
    const implementation = resolveAbTestAssignment({}, 1, "implementation", active);
    expect(implementation).toMatchObject({ row: "second", mix: 1, allocate: true });
    expect(implementation.rows).toEqual({ implementation: "second", planning: "first" });

    const planning = resolveAbTestAssignment(
      { mix: implementation.mix, rows: implementation.rows }, 1, "planning", active);
    expect(planning).toMatchObject({ row: "first", allocate: false });
  });

  it("keeps planning's row when implementation is enabled after the issue started", () => {
    // Mix 1 assigned while planning alone was under test reads bit 0: second.
    const first = resolveAbTestAssignment({}, 1, "planning", ["planning"]);
    expect(first).toMatchObject({ row: "second", mix: 1, allocate: true });

    // The same issue now runs with both stages under test; planning keeps its stored row.
    const later = resolveAbTestAssignment(
      { mix: first.mix, rows: first.rows }, 1, "planning", ["implementation", "planning"]);
    expect(later).toMatchObject({ row: "second", allocate: false });
    expect(later.rows).toEqual({ planning: "second" });
  });

  it("keeps implementation's row when planning is toggled off and on again", () => {
    const first = resolveAbTestAssignment({}, 2, "implementation", ["implementation"]);
    expect(first).toMatchObject({ row: "first", allocate: true });

    const off = resolveAbTestAssignment({ mix: first.mix, rows: first.rows }, 2, "implementation", ["implementation"]);
    expect(off).toMatchObject({ row: "first", allocate: false });

    // Planning comes back, so implementation's position in the active list changes;
    // the stored assignment still answers.
    const on = resolveAbTestAssignment(
      { mix: first.mix, rows: first.rows }, 2, "implementation", ["implementation", "planning"]);
    expect(on).toMatchObject({ row: "first", allocate: false });
  });

  it("gives a stage enabled later a row once and reuses it", () => {
    const planning = resolveAbTestAssignment({}, 1, "planning", ["planning"]);
    const implementation = resolveAbTestAssignment(
      { mix: planning.mix, rows: planning.rows }, 1, "implementation", ["implementation", "planning"]);
    // Implementation sits at position 0 of the active list, so mix 1 is second.
    expect(implementation).toMatchObject({ row: "second", allocate: false });
    expect(implementation.rows).toEqual({ planning: "second", implementation: "second" });

    const retried = resolveAbTestAssignment(
      { mix: implementation.mix, rows: implementation.rows }, 1, "implementation", ["implementation", "planning"]);
    expect(retried).toMatchObject({ row: "second", allocate: false });
  });

  it("freezes a stored pre-persistence mix at its old fixed-bit rows", () => {
    // No rows key: the record predates per-issue persistence.
    const assignment = resolveAbTestAssignment({ mix: 6 }, 0, "implementation", ["implementation", "planning"]);
    expect(assignment).toMatchObject({ allocate: false });
    expect(assignment.rows).toEqual({ implementation: "first", planning: "second", review: "second" });
    // Later calls reuse the frozen rows even though the active list now says otherwise.
    expect(resolveAbTestAssignment({ mix: 6, rows: assignment.rows }, 0, "planning", ["planning"]))
      .toMatchObject({ row: "second", allocate: false });
  });

  it("returns a legacy issue's row for every stage without allocating a mix", () => {
    expect(resolveAbTestAssignment({ legacy: "second" }, 0, "planning", ["planning"]))
      .toEqual({ row: "second", allocate: false });
  });
});
