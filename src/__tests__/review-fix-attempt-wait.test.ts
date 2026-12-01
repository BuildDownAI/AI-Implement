import { describe, expect, it } from "vitest";
import { reviewFixAttemptWaitDelay } from "../restate/review-fix-attempt.js";

const DEADLINE = 10_000;
const GRACE_BOUNDARY = 13_000;
const delay = (now: number) => reviewFixAttemptWaitDelay(now, DEADLINE, GRACE_BOUNDARY, 1_000, 2_000);

describe("reviewFixAttemptWaitDelay", () => {
  it.each([
    [5_000, 1_000, DEADLINE], // full pre-deadline interval
    [9_750, 250, DEADLINE], // clipped to deadline
    [10_000, 2_000, GRACE_BOUNDARY], // exact deadline selects post-deadline interval
    [10_500, 2_000, GRACE_BOUNDARY], // full post-deadline interval
    [12_750, 250, GRACE_BOUNDARY], // clipped to grace boundary
    [9_999, 1, DEADLINE],
    [12_999, 1, GRACE_BOUNDARY],
  ])("at %i sleeps %i ms without crossing %i", (now, expected, boundary) => {
    expect(delay(now)).toBe(expected);
    expect(delay(now)).toBeGreaterThanOrEqual(1);
    expect(now + delay(now)).toBeLessThanOrEqual(boundary);
  });

  it.each([13_000, 14_000])("retains the 1 ms floor at/past the grace boundary (%i)", (now) => {
    expect(delay(now)).toBe(1);
  });
});
