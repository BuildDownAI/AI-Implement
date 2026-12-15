import { beforeEach, describe, expect, it, vi } from "vitest";

// Both reads are faked so no assertion depends on the disk of the machine running the test.
const control = vi.hoisted(() => ({
  path: "/data/dedup.sqlite",
  pathThrows: false,
  statfs: (_path: string): { bsize: number; blocks: number; bavail: number } => ({ bsize: 1, blocks: 1, bavail: 1 }),
  statfsThrows: false,
}));

vi.mock("../dedup.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../dedup.js")>();
  return {
    ...actual,
    getDatabasePath: () => {
      if (control.pathThrows) throw new Error("cannot resolve the database path");
      return { path: control.path, configured: control.path, fellBack: false };
    },
  };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    statfsSync: (path: string) => {
      if (control.statfsThrows) throw new Error("statfs failed");
      return control.statfs(path);
    },
  };
});

import { MIN_FREE_BYTES, readDiskSpace } from "../disk-space.js";

/** A volume whose `bsize` of 1 makes `bavail` and `blocks` read as the byte counts. */
function volume(freeBytes: number, totalBytes: number) {
  return { bsize: 1, blocks: totalBytes, bavail: freeBytes };
}

const TOTAL = 3_000_000_000;

beforeEach(() => {
  control.path = "/data/dedup.sqlite";
  control.pathThrows = false;
  control.statfs = () => volume(TOTAL, TOTAL);
  control.statfsThrows = false;
});

describe("readDiskSpace", () => {
  it("stats the directory holding the database and reports free and total bytes", () => {
    const asked: string[] = [];
    control.path = "/var/lib/ai-implement/dedup.sqlite";
    control.statfs = (path) => {
      asked.push(path);
      return { bsize: 1024, blocks: 3_000_000, bavail: 1_000_000 };
    };

    expect(readDiskSpace()).toEqual({ state: "pass", freeBytes: 1_024_000_000, totalBytes: 3_072_000_000 });
    expect(asked).toEqual(["/var/lib/ai-implement"]);
  });

  it.each([
    ["free below MIN_FREE_BYTES", MIN_FREE_BYTES - 1, TOTAL, "fail"],
    ["free below MIN_FREE_BYTES even when above 20% of the total", 150 * 1024 * 1024, 500 * 1024 * 1024, "fail"],
    ["exactly MIN_FREE_BYTES is not a fail", MIN_FREE_BYTES, TOTAL, "warn"],
    ["free one byte below 20% of the total", TOTAL / 5 - 1, TOTAL, "warn"],
    ["exactly 20% of the total", TOTAL / 5, TOTAL, "pass"],
    ["free one byte above 20% of the total", TOTAL / 5 + 1, TOTAL, "pass"],
    ["a full volume", TOTAL, TOTAL, "pass"],
  ] as const)("answers %s as %s", (_case, freeBytes, totalBytes, state) => {
    control.statfs = () => volume(freeBytes, totalBytes);

    expect(readDiskSpace()).toEqual({ state, freeBytes, totalBytes });
  });

  it.each([
    ["statfsSync throws", () => { control.statfsThrows = true; }],
    ["the database path cannot be resolved", () => { control.pathThrows = true; }],
    ["the total is zero", () => { control.statfs = () => volume(0, 0); }],
  ])("answers cannot-verify with no sizes when %s", (_case, arrange) => {
    arrange();

    expect(readDiskSpace()).toEqual({ state: "cannot-verify", freeBytes: null, totalBytes: null });
  });
});
