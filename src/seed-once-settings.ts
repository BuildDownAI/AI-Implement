import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { KG_DIR } from "./kg-sidecar.js";
import { validateKgSourcesDocument, validateKgCodeRepo, validateKgGraphLabel } from "./kg-refresh-source.js";

/**
 * Settings an environment variable writes once, when no row exists. From then on the row is the
 * authority and the variable is inert (ADR 022); `main()` seeds from this list and the setup checks
 * read it, so a new seed is both seeded and checked.
 *
 * Its own module because it reads keys from both `orchestrator-settings.ts` and `runner-mode.ts`,
 * which many tests mock in part; neither of those modules loads the other.
 */

import {
  KG_GRAPH_SOURCE_SETTING_KEY,
  KG_NAMESPACE_SETTING_KEY,
  KG_STARDOG_RUN_TOKEN_HANDLED_SETTING_KEY,
  setStardogValues,
  STARDOG_RUN_TOKEN_REF,
} from "./kg-graph-source.js";
import { getDb } from "./dedup.js";
import {
  KG_BASE_REPO_KEY,
  LINEAR_PICKUP_LABEL_KEY,
  RUNNER_IMAGE_ALLOWED_PREFIXES_KEY,
  validateRunnerImagePrefixes,
} from "./orchestrator-settings.js";
import {
  KG_EXECUTION_MODE_SETTING_KEY,
  KG_MATERIALIZE_DIRECT_SETTING_KEY,
  parseKgExecutionModeEnv,
  parseKgMaterializeDirectEnv,
} from "./runner-mode.js";

export interface SeedOnceSetting {
  variable: string;
  key: string;
  /** The admin page that changes the setting after the first boot. */
  page: string;
  /** What the seed writes for this value: the row, nothing (`null`), or nothing with an error to log. */
  seedValue(raw: string | undefined): string | null | { error: string };
}

const trimmed = (raw: string | undefined): string | null => raw?.trim() || null;

const validated = (validate: (raw: unknown) => string | null): SeedOnceSetting["seedValue"] => raw => {
  try { return validate(raw ?? null); }
  catch (error) { return { error: (error as Error).message }; }
};

/** In the order `main()` seeds them. */
export const SEED_ONCE_SETTINGS: readonly SeedOnceSetting[] = [
  { variable: "KG_CODE_REPO", key: "kg_code_repo", page: "/admin#kg-pipelines", seedValue: validated(validateKgCodeRepo) },
  { variable: "KG_GRAPH_LABEL", key: "kg_graph_label", page: "/admin#kg-pipelines", seedValue: validated(validateKgGraphLabel) },
  { variable: "KG_BACKEND", key: KG_GRAPH_SOURCE_SETTING_KEY, page: "/admin#kg-pipelines", seedValue: (raw) => raw === "stardog_run" ? raw : null },
  ...[
    ["KG_STARDOG_DB", "kg_stardog_db"],
    ["KG_STARDOG_RUN_ENDPOINT", "kg_stardog_run_endpoint"],
    ["KG_STARDOG_RUN_CONSOLE", "kg_stardog_run_console"],
    ["KG_NAMESPACE", KG_NAMESPACE_SETTING_KEY],
  ].map(([variable, key]) => ({ variable, key, page: "/admin#kg-pipelines", seedValue: trimmed })),
  { variable: "KG_BASE_REPO", key: KG_BASE_REPO_KEY, page: "/admin#settings", seedValue: trimmed },
  {
    variable: "KG_MATERIALIZE_DIRECT",
    key: KG_MATERIALIZE_DIRECT_SETTING_KEY,
    page: "/admin#kg-pipelines",
    seedValue: (raw) => {
      const enabled = parseKgMaterializeDirectEnv(raw);
      return enabled === undefined ? null : String(enabled);
    },
  },
  {
    variable: "KG_EXECUTION_MODE",
    key: KG_EXECUTION_MODE_SETTING_KEY,
    page: "/admin#kg-pipelines",
    seedValue: (raw) => parseKgExecutionModeEnv(raw) ?? null,
  },
  { variable: "LINEAR_PICKUP_LABEL", key: LINEAR_PICKUP_LABEL_KEY, page: "/admin#settings", seedValue: trimmed },
  {
    variable: "RUNNER_IMAGE_ALLOWED_PREFIXES",
    key: RUNNER_IMAGE_ALLOWED_PREFIXES_KEY,
    page: "/admin#settings",
    seedValue: (raw) => {
      const parsed = validateRunnerImagePrefixes(raw ?? null);
      return "error" in parsed ? parsed : parsed.value;
    },
  },
];

/**
 * Writes each `SEED_ONCE_SETTINGS` row from `env` where none exists yet. Call once at boot, after
 * `initSettingsTable()`. A KG save or clear writes the row even when the saved value is empty, so the
 * row's presence records that the value is handled and a later boot never restores the environment value.
 * The token has no setting row, so a successful store or clear writes its non-secret marker instead; a
 * failed store writes neither, leaving the next boot free to retry.
 */
export function seedSettingsFromEnv(env: Readonly<Record<string, string | undefined>> = process.env, kgDir: string = KG_DIR): void {
  const db = getDb();
  if (env.KG_STARDOG_RUN_TOKEN &&
      !db.prepare("SELECT 1 FROM settings WHERE key = ?").get(KG_STARDOG_RUN_TOKEN_HANDLED_SETTING_KEY) &&
      !db.prepare("SELECT 1 FROM model_protected_secrets WHERE secret_ref = ?").get(STARDOG_RUN_TOKEN_REF)) {
    try {
      setStardogValues({ token: env.KG_STARDOG_RUN_TOKEN });
    } catch {
      // Keep boot available and leave the secret row and its handled marker absent, so the
      // next boot retries. Never log the token or exception text from the secret-storage boundary.
      console.warn("[settings] KG_STARDOG_RUN_TOKEN could not be stored; check RUNNER_TOKEN_SECRET and retry at next boot");
    }
  }
  for (const setting of SEED_ONCE_SETTINGS) {
    const seed = setting.seedValue(env[setting.variable]);
    if (seed === null) continue;
    if (db.prepare("SELECT 1 FROM settings WHERE key = ?").get(setting.key)) continue;
    if (typeof seed === "string") {
      db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(setting.key, seed);
    } else {
      console.warn(`[settings] ${setting.variable} is invalid (${seed.error}), so it was not seeded`);
    }
  }
  if (!db.prepare("SELECT 1 FROM settings WHERE key = ?").get("kg_code_repo")) {
    let codeRepo: string | null = null;
    try {
      const sources = parse(readFileSync(join(kgDir, "sources.yml"), "utf8"));
      codeRepo = validateKgCodeRepo(sources?.code_repo?.slug ?? null);
    } catch {
      // Optional image carry-over: absent, unreadable or invalid sources must not stop boot.
    }
    if (codeRepo) db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run("kg_code_repo", codeRepo);
  }
  if (!db.prepare("SELECT 1 FROM settings WHERE key = ?").get("kg_sources_yml") &&
      !existsSync(join(kgDir, ".base-only")) && existsSync(join(kgDir, "sources.yml"))) {
    try {
      const text = readFileSync(join(kgDir, "sources.yml"), "utf8");
      validateKgSourcesDocument(text);
      db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run("kg_sources_yml", text);
    } catch (error) {
      console.warn(`[settings] kg_sources_yml was not seeded: ${(error as Error).message}`);
    }
  }

}
