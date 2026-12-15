/**
 * The orchestrator's data volume, read live so `GET /` can say when it is almost full.
 * This module must not import `kg-refresh.ts`: that module is in an import cycle with the
 * Restate endpoint, and importing it from the health path can stop boot.
 */
import { statfsSync } from "node:fs";
import { dirname } from "node:path";
import { getDatabasePath } from "./dedup.js";

/**
 * Refuse to stage below this much free space on the volume. The volume also
 * holds the SQLite database; a full disk corrupts more than a failed refresh.
 */
export const MIN_FREE_BYTES = 200 * 1024 * 1024;

export type DiskSpaceState = "pass" | "warn" | "fail" | "cannot-verify";

/** What the data volume holds, with the sizes `null` whenever the state is `cannot-verify`. */
export interface DiskSpaceReading {
  state: DiskSpaceState;
  freeBytes: number | null;
  totalBytes: number | null;
}

/**
 * Reads the volume holding the database. Never throws: a volume that cannot be read is
 * `cannot-verify`, so the public health body still answers.
 */
export function readDiskSpace(): DiskSpaceReading {
  try {
    const { path } = getDatabasePath();
    const stats = statfsSync(dirname(path));
    const freeBytes = stats.bavail * stats.bsize;
    const totalBytes = stats.blocks * stats.bsize;
    if (totalBytes === 0) return { state: "cannot-verify", freeBytes: null, totalBytes: null };
    const state = freeBytes < MIN_FREE_BYTES ? "fail" : freeBytes * 5 < totalBytes ? "warn" : "pass";
    return { state, freeBytes, totalBytes };
  } catch {
    return { state: "cannot-verify", freeBytes: null, totalBytes: null };
  }
}
