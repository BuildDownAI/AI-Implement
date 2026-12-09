import { hookOutputTail, runHookScript } from "./hooks.js";
import { neutralizeFences } from "../../completion-classification.js";
import { restoreWorkspace, snapshotWorkspace } from "../workspace-guard.js";

export async function runVerifyHook(verifyScriptPath: string, workspaceDir: string) {
  const hookStarted = Date.now();
  let exitCode: number;
  let hookOutput: string;
  let hookSecrets: string[] | undefined;
  // The hook runs before push, which stages with `git add -A`: whatever it changes in
  // the tree would ship. Snapshot first and restore after, pass or fail.
  const workspaceSnapshot = snapshotWorkspace(workspaceDir);
  let guarded = workspaceSnapshot !== null;
  try {
    const result = await runHookScript("verify", verifyScriptPath, workspaceDir);
    exitCode = result.exitCode;
    hookOutput = result.output;
    hookSecrets = result.secrets;
  } catch (err) {
    // A missing script or spawn failure is a hook failure the agent can act on, not a crash.
    exitCode = 1;
    hookOutput = String(err instanceof Error ? err.message : err);
  } finally {
    if (!restoreWorkspace(workspaceSnapshot)) guarded = false;
  }
  return {
    exitCode,
    output: neutralizeFences(hookOutputTail(hookOutput, hookSecrets)),
    guarded,
    durationMs: Date.now() - hookStarted,
  };
}
