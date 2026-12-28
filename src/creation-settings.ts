/**
 * Creation settings the control plane applies when it creates an orchestrator (AII-2281).
 *
 * Each setting is applied independently and reports one result, so an older orchestrator can receive a name it
 * does not know without failing the names it does. The function has no caller yet; the admin tool of the next
 * issue is the only entry point. It changes no project: a mapping created afterward follows the existing
 * `upsertMappingAction` rule and starts configured when the orchestrator defaults are configured.
 *
 * `legacy` never turns configured defaults off: doing so strands every configured project that does not set all
 * three of its own stages, whose issues are refused and parked.
 */
import { getOrchestratorDefaults } from "./agent-config-store.js";
import { getDb } from "./dedup.js";
import { REPO_PROMPT_FILES_KEY } from "./orchestrator-settings.js";
import { createModelProtectedSecrets } from "./model-protected-secrets.js";
import type { ModelProtectedSecrets } from "./model-protected-secrets.js";
import {
  EnvironmentCredentialError,
  hasDisabledAdoptedProfile,
  importEnvironmentCredentialDefaults,
  importOpenRouterEnvironmentCredential,
} from "./model-account-cli.js";

export type CreationSettingStatus = "applied" | "unchanged" | "skipped" | "unsupported";

export type CreationSettingReason =
  | "no_credential"
  | "resolution_failed"
  | "adopted_profile_disabled"
  | "configured_defaults_kept"
  | "invalid_value"
  | "unknown_setting";

export interface CreationSettingResult {
  status: CreationSettingStatus;
  reason?: CreationSettingReason;
}

export interface CreationSettingsDeps {
  env: NodeJS.ProcessEnv;
  secrets: () => ModelProtectedSecrets;
  log: (line: string) => void;
}

function defaultDeps(): CreationSettingsDeps {
  return {
    env: process.env,
    secrets: () => createModelProtectedSecrets({ env: process.env }),
    log: (line) => console.log(line),
  };
}

/**
 * Applies a map of creation settings and returns one result per input name.
 * Never throws for one bad name: an unknown or failing setting is reported by its own entry.
 */
export function applyCreationSettings(
  settings: Record<string, string>,
  deps: CreationSettingsDeps = defaultDeps(),
): Record<string, CreationSettingResult> {
  const results = Object.fromEntries(Object.entries(settings).map(([name, value]): [string, CreationSettingResult] => [
    name,
    name === "stageDefaults"
      ? applyStageDefaultsSafely(value, deps)
      : name === "repoPromptFiles"
        ? applyRepoPromptFilesSafely(value)
        : name === "openRouterAccount"
          ? applyOpenRouterAccountSafely(value, deps)
          : { status: "unsupported", reason: "unknown_setting" },
  ]));
  // Names and statuses only; a credential value never reaches a log line.
  const summary = Object.entries(results).map(([name, result]) => `${name}=${result.status}`).join(" ");
  deps.log(`[creation-settings]${summary ? ` ${summary}` : ""}`);
  return results;
}

function applyStageDefaultsSafely(value: string, deps: CreationSettingsDeps): CreationSettingResult {
  try {
    return applyStageDefaults(value, deps);
  } catch {
    return { status: "skipped", reason: "resolution_failed" };
  }
}

function applyStageDefaults(value: string, deps: CreationSettingsDeps): CreationSettingResult {
  if (value === "legacy") {
    return getOrchestratorDefaults()?.config.mode === "configured"
      ? { status: "skipped", reason: "configured_defaults_kept" }
      : { status: "unchanged" };
  }
  if (value !== "configured") return { status: "unsupported", reason: "invalid_value" };
  try {
    // The guard and the import share one transaction, so the import rolls back when the defaults do not resolve.
    return getDb().transaction((): CreationSettingResult => {
      const existing = getOrchestratorDefaults();
      if (existing?.config.mode === "configured") {
        return hasDisabledAdoptedProfile(existing.config)
          ? { status: "skipped", reason: "adopted_profile_disabled" }
          : { status: "unchanged" };
      }
      importEnvironmentCredentialDefaults(deps.env, deps.secrets());
      return { status: "applied" };
    }).immediate();
  } catch (error) {
    return error instanceof EnvironmentCredentialError && error.status === 404
      ? { status: "skipped", reason: "no_credential" }
      : { status: "skipped", reason: "resolution_failed" };
  }
}

function applyOpenRouterAccountSafely(value: string, deps: CreationSettingsDeps): CreationSettingResult {
  if (value !== "adopt") return { status: "unsupported", reason: "invalid_value" };
  try {
    const outcome = importOpenRouterEnvironmentCredential(deps.env, deps.secrets());
    return outcome === "disabled"
      ? { status: "skipped", reason: "adopted_profile_disabled" }
      : { status: outcome };
  } catch (error) {
    return error instanceof EnvironmentCredentialError && error.status === 404
      ? { status: "skipped", reason: "no_credential" }
      : { status: "skipped", reason: "resolution_failed" };
  }
}

function applyRepoPromptFilesSafely(value: string): CreationSettingResult {
  if (value !== "ignore" && value !== "use") return { status: "unsupported", reason: "invalid_value" };
  try {
    const db = getDb();
    const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(REPO_PROMPT_FILES_KEY) as
      | { value: string }
      | undefined;
    if (row?.value === value) return { status: "unchanged" };
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(REPO_PROMPT_FILES_KEY, value);
    return { status: "applied" };
  } catch {
    return { status: "skipped", reason: "resolution_failed" };
  }
}
