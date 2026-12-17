import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const FILE = ["ai-output", ".study-retained.json"] as const;

/** Names in ai-output/comments that a study call wrote and cleanup could not remove; plan collection skips them. */
export function readStudyRetained(workspaceDir: string): Set<string> {
  try {
    const path = join(workspaceDir, ...FILE);
    if (!existsSync(path)) return new Set();
    const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
    return new Set(Array.isArray(parsed) ? parsed.filter((n): n is string => typeof n === "string") : []);
  } catch {
    return new Set();
  }
}

export function recordStudyRetained(workspaceDir: string, names: string[]): void {
  if (names.length === 0) return;
  const all = new Set([...readStudyRetained(workspaceDir), ...names]);
  try {
    mkdirSync(join(workspaceDir, "ai-output"), { recursive: true });
    writeFileSync(join(workspaceDir, ...FILE), JSON.stringify([...all]));
  } catch (err) {
    console.warn(`[planning-study] could not record retained study files: ${err instanceof Error ? err.message : String(err)}`);
  }
}
