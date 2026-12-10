import { describe, expect, it } from "vitest";
import { STAGE_NAMES } from "../agent-config.js";
import { abTestRowFor } from "../restate/model-ab-test.js";

describe("abTestRowFor", () => {
  it.each(STAGE_NAMES)("preserves a legacy second row for %s", stage => {
    expect(abTestRowFor({ legacy: "second" }, stage)).toBe("second");
  });

  it("uses implementation bit 0, planning bit 1 and review bit 2", () => {
    expect(STAGE_NAMES.map(stage => abTestRowFor({ mix: 6 }, stage)))
      .toEqual(["second", "first", "second"]);
  });

  it.each(STAGE_NAMES)("treats mix zero as first for %s", stage => {
    expect(abTestRowFor({ mix: 0 }, stage)).toBe("first");
  });
});
