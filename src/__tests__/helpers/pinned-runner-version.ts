import { readFileSync } from "node:fs";

/** A tool version pinned by an `ARG` in Dockerfile.session. */
export type PinnedRunnerVersion = "CLAUDE_CODE_VERSION" | "CODEX_CLI_VERSION";

const dockerfile = readFileSync("Dockerfile.session", "utf8");

/** Reads a pinned tool version, so a test follows the version the runner image installs. */
export function pinnedRunnerVersion(name: PinnedRunnerVersion): string {
  const match = dockerfile.match(new RegExp(`^ARG ${name}=([^\\n]+)$`, "m"));
  if (!match) throw new Error(`${name} must be pinned in Dockerfile.session`);
  return match[1].trim();
}
