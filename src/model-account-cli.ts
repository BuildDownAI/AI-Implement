import { TerminalError } from "@restatedev/restate-sdk";
import { adoptProjects, type AdoptionDeps } from "./agent-config-adoption.js";
import { getProjectStageConfig, readStageInputsFingerprint, setProjectStageConfig } from "./agent-config-store.js";
import { getMappings } from "./config.js";
import { getRunnerMode } from "./runner-mode.js";
import { getBranchSha, getDefaultBranchFileText } from "./github.js";
import { getScopedInstallationToken } from "./github-app-auth.js";
import { createAgentConfigAdminDeps } from "./model-auth-runtime.js";
import { resolveDefaultRunnerImage } from "./repo-image.js";
/**
 * Operator command for hosted model accounts: `node dist/model-account-cli.js <command> ...`, run on the
 * orchestrator machine (for example through `fly ssh console`). ChatGPT plan commands: `chatgpt-import`,
 * `chatgpt-status`, `chatgpt-logout`, each with `--profile <id>`. API credential commands: `secret-import` and
 * `secret-delete`, each with `--ref model-account:<name>`, over the encrypted store in model-protected-secrets.ts.
 * `adopt-env` migrates the ambient Claude credential and configures defaults without opting projects in.
 *
 * Trust boundary: the operator shell on this machine to the protected session store. The record enters only through
 * stdin (never argv). No token reaches stdout, stderr, or an error message; failures print fixed text.
 */
import { STAGE_NAMES, type StageAgentConfigurationV1 } from "./agent-config.js";
import { DEFAULT_MODEL } from "./pipeline/default-model.js";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getAccountProfile, getOrchestratorDefaults, saveAccountProfileRevision, setOrchestratorDefaults, storedMetadataCredentialResolver } from "./agent-config-store.js";
import type { AccountProfileProjection } from "./agent-config-store.js";
import { revoke } from "./chatgpt-plan-login.js";
import { HOST_ID_KEY, SafeError, importChatGptRecord, latestPlanSequence, orchestratorHostId } from "./chatgpt-pairing.js";
import { getDb, useReadOnlyDb } from "./dedup.js";
import { createModelProtectedSecrets } from "./model-protected-secrets.js";
import type { ModelProtectedSecrets, ProtectedSecretFailure } from "./model-protected-secrets.js";
import { initKeyBindingsTable, readKeyBinding } from "./key-bindings.js";
import { MODEL_ACCOUNT_REF_PATTERN, OPENROUTER_ADOPTED, OPENROUTER_ADOPTED_KEY_REMOVAL_REFUSED } from "./model-credentials.js";
import { createModelSessionKeyProvider } from "./model-session-keys.js";
import { createModelSessionStore } from "./model-session-store.js";
import type { ModelSessionStore } from "./model-session-store.js";
import { readChatGptPlanState, requestChatGptPlanRefresh } from "./restate/chatgpt-plan-account.js";

export { HOST_ID_KEY, latestPlanSequence, orchestratorHostId };
const OPERATOR = "model-account-cli";
const USAGE =
  "usage: model-account-cli <chatgpt-import|chatgpt-status|chatgpt-logout> --profile <id>   (import reads the record JSON from stdin)\n" +
  "       model-account-cli <secret-import|secret-delete> --ref model-account:<name>   (import reads the API key or Bedrock JSON from stdin)\n" +
  "       model-account-cli adopt-env\n       model-account-cli adopt-projects [--project <key>] [--dry-run]";

export interface CliDeps {
  adoption?: () => AdoptionDeps;
  store: () => ModelSessionStore;
  /** Returns the orchestrator's host id, creating it on first use. */
  hostId: () => string;
  /** Latest plan-record checkpoint sequence, read without decrypting; null when no row exists. */
  planSequence: (profileId: string) => number | null;
  getProfile: (profileId: string) => AccountProfileProjection | null;
  requestRefresh: (profileId: string) => Promise<void>;
  readState: (profileId: string) => Promise<{ lastOutcome: string } | null>;
  /** Encrypted API-key and Bedrock credential store (AII-1411). */
  secrets: () => ModelProtectedSecrets;
  fetch: typeof fetch;
  readStdin: () => Promise<string>;
  now: () => number;
  env: NodeJS.ProcessEnv;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

/** An error whose message is safe to print: fixed text only. */
class CliError extends SafeError {}

function operatorStore(): ModelSessionStore {
  return createModelSessionStore({
    keys: createModelSessionKeyProvider(),
    verifyOwner: () => false,
    authorizeOperator: (operator) => operator === OPERATOR, // shell access on this machine is the boundary
    db: () => getDb(),
  });
}

/** Import needs an active profile. Status and logout also accept a disabled or archived one: retiring a profile leaves its stored session, and sign-out must still reach it. */
function requireProfile(profileId: string, deps: CliDeps, opts: { allowInactive?: boolean } = {}): void {
  const profile = deps.getProfile(profileId);
  if (!profile) throw new CliError("unknown profile");
  if (profile.authMode !== "codex-subscription") throw new CliError("profile is not a codex-subscription profile");
  if (profile.status !== "active" && !opts.allowInactive) throw new CliError("profile is not active");
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text);
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function readStored(store: ModelSessionStore, profileId: string): { data: Record<string, unknown> | null; sequence: number | null } {
  const read = store.readPlanRecord(profileId);
  if (!read.ok) {
    if (read.reason === "no_state") return { data: null, sequence: null };
    if (read.reason === "key_mismatch") throw new CliError("the stored record was sealed under another RUNNER_TOKEN_SECRET; sign in and import again");
    throw new CliError("could not read the stored record");
  }
  return { data: parseJsonObject(read.sessionData), sequence: read.stateSequence };
}

const IMPORT_FAILURES: Record<string, string> = {
  unknown_profile: "unknown profile",
  wrong_type: "profile is not a codex-subscription profile",
  inactive: "profile is not active",
  not_object: "stdin is not a JSON object",
  stale_sequence: "the record changed during import; run the import again",
  write_failed: "could not write the record",
};

async function chatgptImport(profileId: string, deps: CliDeps): Promise<void> {
  if (!deps.env.RUNNER_TOKEN_SECRET) throw new CliError("RUNNER_TOKEN_SECRET is not set; the session key derives from it");
  requireProfile(profileId, deps);
  const result = await importChatGptRecord(profileId, parseJsonObject(await deps.readStdin()), { ...deps, readState: undefined, operator: OPERATOR });
  if (!result.ok) {
    throw new CliError(result.code === "invalid_record" ? `record failed validation: ${result.reason}` : IMPORT_FAILURES[result.code]);
  }
  if (!result.refreshRequested) {
    deps.stdout(`profile=${profileId} chatgpt-import imported, refresh not requested`);
    throw new CliError("imported, but the refresh request failed; check the Restate ingress");
  }
  deps.stdout(`profile=${profileId} chatgpt-import ok host=${result.hostId}`);
}

async function chatgptStatus(profileId: string, deps: CliDeps): Promise<void> {
  requireProfile(profileId, deps, { allowInactive: true });
  const { data } = readStored(deps.store(), profileId);
  if (!data) throw new CliError("no record stored for this profile");
  const str = (k: string): string => (typeof data[k] === "string" && data[k] ? (data[k] as string) : "-");
  let outcome = "unknown";
  try {
    const state = await deps.readState(profileId);
    outcome = state ? state.lastOutcome : "never run";
  } catch {
    /* ingress unreachable: leave unknown */
  }
  const signedOut = !data.refreshToken;
  const exp = data.accessTokenExpiresAt;
  const left = signedOut || typeof exp !== "number" ? "-" : String(Math.floor((exp - deps.now()) / 1000));
  deps.stdout(`State: ${signedOut ? "signed out" : "signed in"}`);
  deps.stdout(`Email: ${str("email")}`);
  deps.stdout(`Subject: ${str("subject")}`);
  deps.stdout(`Client id: ${str("clientId").slice(0, 10)}`);
  deps.stdout(`Host id: ${str("extAgentHostId")}`);
  deps.stdout(`Seconds left: ${left}`);
  deps.stdout(`Last refresh outcome: ${outcome}`);
  deps.stdout(`profile=${profileId} chatgpt-status ok`);
}

async function chatgptLogout(profileId: string, deps: CliDeps): Promise<void> {
  requireProfile(profileId, deps, { allowInactive: true });
  const store = deps.store();
  const { data, sequence } = readStored(store, profileId);
  if (!data) throw new CliError("no record stored for this profile");
  let confirmed = false;
  if (typeof data.refreshToken === "string" && data.refreshToken && typeof data.clientId === "string") {
    try {
      confirmed = await revoke({ refreshToken: data.refreshToken, clientId: data.clientId }, deps);
    } catch {
      confirmed = false;
    }
  }
  const { accessToken: _a, refreshToken: _r, idToken: _i, ...rest } = data;
  const written = store.writePlanRecord({ profileId, expectedSequence: sequence, sessionData: JSON.stringify(rest), operator: OPERATOR });
  if (!written.ok) throw new CliError("could not write the tokenless record");
  deps.stdout(`profile=${profileId} chatgpt-logout tokens removed, revocation ${confirmed ? "confirmed" : "not confirmed"}`);
  if (!confirmed) deps.stdout("Revocation was not confirmed. You can disconnect the app in ChatGPT settings.");
}

const SECRET_FAILURES: Record<ProtectedSecretFailure, string> = {
  invalid_ref: "the reference is not a valid model-account reference",
  invalid_value: "stdin is not a valid API key or Bedrock credential bundle",
  key_unavailable: "RUNNER_TOKEN_SECRET is not set; the encryption key derives from it",
  row_missing: "could not write the credential",
  decrypt_failed: "could not write the credential",
  write_failed: "could not write the credential",
};

/** A key is one line; a trailing newline from `echo` or a heredoc is dropped, nothing else is trimmed. */
function parseSecretInput(raw: string): string | Record<string, unknown> {
  const text = raw.replace(/\r?\n$/, "");
  return parseJsonObject(text) ?? text;
}

async function secretImport(ref: string, deps: CliDeps): Promise<void> {
  if (!deps.env.RUNNER_TOKEN_SECRET) throw new CliError(SECRET_FAILURES.key_unavailable);
  const result = deps.secrets().write(ref, parseSecretInput(await deps.readStdin()) as never);
  if (!result.ok) throw new CliError(SECRET_FAILURES[result.code]);
  deps.stdout(`ref=${ref} secret-import ok`);
}

async function secretDelete(ref: string, deps: CliDeps): Promise<void> {
  // Before the binding check, whose message would send the operator to a removal that is also refused.
  if (OPENROUTER_ADOPTED.some(({ profileId }) => ref === `model-account:${profileId}`)) {
    throw new CliError(OPENROUTER_ADOPTED_KEY_REMOVAL_REFUSED);
  }
  let binding: ReturnType<typeof readKeyBinding>;
  try {
    initKeyBindingsTable();
    binding = readKeyBinding(ref);
  } catch {
    throw new CliError("could not read the credential binding");
  }
  if (binding) throw new CliError("this key was stored on Models & providers; remove it there or with DELETE /api/model-accounts/:id/credential");
  const result = deps.secrets().delete(ref);
  if (!result.ok) throw new CliError("could not delete the credential");
  deps.stdout(`ref=${ref} secret-delete ok`);
}

/** Fixed identifiers make retries reuse the adopted profile rather than minting accounts. */
const ADOPTED_IDS = ["adopted-env-claude-subscription", "adopted-env-anthropic-api-key"];

/** Fixed messages only: failures may be persisted in a Restate journal. */
export class EnvironmentCredentialError extends TerminalError {
  constructor(public readonly status: number, message: string) { super(message, { errorCode: status }); }
}

/** Do not overwrite a reference owned by another profile or an orphaned import. */
function assertAdoptedRefIsFree(profileId: string, ref: string, isNewProfile: boolean): void {
  const owners = getDb().prepare("SELECT profile_id, metadata_json FROM model_account_profile_revisions").all() as Array<{ profile_id: string; metadata_json: string }>;
  if (owners.some(row => row.profile_id !== profileId && JSON.parse(row.metadata_json).credentialRef === ref) ||
      (isNewProfile && getDb().prepare("SELECT 1 FROM model_protected_secrets WHERE secret_ref = ?").get(ref))) {
    throw new EnvironmentCredentialError(409, "adopted credential reference is already in use");
  }
}

/** Imports only the account and sealed credential; never changes stage defaults. */
export function importEnvironmentCredential(env: NodeJS.ProcessEnv, secrets: ModelProtectedSecrets): {
  profileId: string; authMode: "claude-subscription" | "anthropic-api-key";
  result: "created" | "already-imported"; keyIgnored: boolean;
} {
  try {
    return getDb().transaction(() => {
      const token = env.CLAUDE_CODE_OAUTH_TOKEN;
      const key = env.ANTHROPIC_API_KEY;
      const value = token || key;
      if (!value) throw new EnvironmentCredentialError(404, "no model credential in the environment");
      if (!env.RUNNER_TOKEN_SECRET) throw new EnvironmentCredentialError(503, SECRET_FAILURES.key_unavailable);
      const authMode: "claude-subscription" | "anthropic-api-key" = token ? "claude-subscription" : "anthropic-api-key";
      const profileId = `adopted-env-${authMode}`;
      const ref = `model-account:${profileId}`;
      const profile = getAccountProfile(profileId);
      if (profile && profile.status !== "active") throw new EnvironmentCredentialError(409, "adopted profile is disabled");
      if (profile && (profile.agent !== "claude" || profile.provider !== "anthropic" || profile.authMode !== authMode ||
          storedMetadataCredentialResolver.lookup(profileId, profile.revision) !== ref)) {
        throw new EnvironmentCredentialError(409, "adopted profile identifier is already in use");
      }
      assertAdoptedRefIsFree(profileId, ref, !profile);
      if (!profile) saveAccountProfileRevision({
        profileId, identity: "Adopted environment credential", revision: 1,
        agent: "claude", provider: "anthropic", authMode, metadata: { credentialRef: ref },
      });
      const needsWrite = !profile || !secrets.open(ref).ok;
      if (needsWrite) {
        const result = secrets.write(ref, value);
        if (!result.ok) throw new EnvironmentCredentialError(result.code === "key_unavailable" ? 503 : 500, SECRET_FAILURES[result.code]);
      }
      return { profileId, authMode, result: needsWrite ? "created" as const : "already-imported" as const, keyIgnored: Boolean(token && key) };
    }).immediate();
  } catch (error) {
    if (error instanceof EnvironmentCredentialError) throw error;
    throw new EnvironmentCredentialError(500, "could not import the environment credential");
  }
}

/**
 * Stores OPENROUTER_API_KEY as one account per agent; never changes stage defaults.
 * The environment is the source of the key, so a stored value that differs is replaced.
 * These accounts are not in ADOPTED_IDS: they never affect `stageDefaults` or `adopt-env`.
 */
export function importOpenRouterEnvironmentCredential(
  env: NodeJS.ProcessEnv, secrets: ModelProtectedSecrets,
): "applied" | "unchanged" | "disabled" {
  try {
    return getDb().transaction(() => {
      const key = env.OPENROUTER_API_KEY;
      if (!key) throw new EnvironmentCredentialError(404, "no OpenRouter credential in the environment");
      if (!env.RUNNER_TOKEN_SECRET) throw new EnvironmentCredentialError(503, SECRET_FAILURES.key_unavailable);
      const targets = OPENROUTER_ADOPTED.map(({ profileId, agent }) => ({
        profileId, agent, ref: `model-account:${profileId}`, profile: getAccountProfile(profileId),
      }));
      // A returned value commits, so every refusal must come before the first write.
      // Kind comes before status: a retired profile of another kind is not a disabled adoption.
      for (const { profileId, agent, ref, profile } of targets) {
        if (profile && (profile.agent !== agent || profile.provider !== "openrouter" || profile.authMode !== "openrouter-api-key" ||
            storedMetadataCredentialResolver.lookup(profileId, profile.revision) !== ref)) {
          throw new EnvironmentCredentialError(409, "adopted profile identifier is already in use");
        }
      }
      if (targets.some(({ profile }) => profile && profile.status !== "active")) return "disabled" as const;
      for (const { profileId, ref, profile } of targets) assertAdoptedRefIsFree(profileId, ref, !profile);
      let written = false;
      for (const { profileId, agent, ref, profile } of targets) {
        if (!profile) saveAccountProfileRevision({
          profileId, identity: `Adopted OpenRouter credential (${agent})`, revision: 1,
          agent, provider: "openrouter", authMode: "openrouter-api-key", metadata: { credentialRef: ref },
        });
        const stored = profile ? secrets.open(ref) : undefined;
        if (stored?.ok && stored.value === key) continue;
        const result = secrets.write(ref, key);
        if (!result.ok) throw new EnvironmentCredentialError(result.code === "key_unavailable" ? 503 : 500, SECRET_FAILURES[result.code]);
        written = true;
      }
      return written ? "applied" as const : "unchanged" as const;
    }).immediate();
  } catch (error) {
    if (error instanceof EnvironmentCredentialError) throw error;
    throw new EnvironmentCredentialError(500, "could not import the environment credential");
  }
}

/** A configured defaults selection names an adopted profile that is no longer active. */
export function hasDisabledAdoptedProfile(config: StageAgentConfigurationV1): boolean {
  return STAGE_NAMES.some((stage) => {
    const id = config.stages?.[stage]?.accountProfileId;
    return Boolean(id && ADOPTED_IDS.includes(id) && getAccountProfile(id)?.status !== "active");
  });
}

export interface EnvironmentCredentialDefaults {
  config: StageAgentConfigurationV1;
  profileId: string;
  keyIgnored: boolean;
}

/**
 * Imports the environment credential and stores configured three-stage defaults.
 * Run inside a transaction: a defaults-resolution failure must roll back the import too.
 * Shared by `adopt-env` and the control plane's creation settings so the two cannot drift.
 */
export function importEnvironmentCredentialDefaults(env: NodeJS.ProcessEnv, secrets: ModelProtectedSecrets): EnvironmentCredentialDefaults {
  const { profileId, keyIgnored } = importEnvironmentCredential(env, secrets);
  const stage = { agent: "claude" as const, provider: "anthropic" as const, model: DEFAULT_MODEL,
    accountProfileId: profileId, invocationTimeoutMs: 90 * 60 * 1000 };
  const config: StageAgentConfigurationV1 = { version: 1, mode: "configured",
    stages: { planning: stage, implementation: stage, review: stage } };
  setOrchestratorDefaults(config, OPERATOR);
  return { config, profileId, keyIgnored };
}

function adoptEnv(deps: CliDeps): void {
  const config = getDb().transaction((): StageAgentConfigurationV1 => {
    const existing = getOrchestratorDefaults();
    if (existing?.config.mode === "configured") {
      if (hasDisabledAdoptedProfile(existing.config)) throw new CliError("adopted profile is disabled");
      deps.stdout("adopt-env defaults already configured; no changes");
      return existing.config;
    }
    const { config: defaults, keyIgnored } = importEnvironmentCredentialDefaults(deps.env, deps.secrets());
    if (keyIgnored) deps.stdout("ANTHROPIC_API_KEY ignored; CLAUDE_CODE_OAUTH_TOKEN takes precedence");
    return defaults;
  }).immediate();
  for (const stage of STAGE_NAMES) deps.stdout(`${stage}: ${JSON.stringify(config.stages?.[stage])}`);
}

const SECRET_COMMANDS: Record<string, (ref: string, deps: CliDeps) => Promise<void>> = {
  "secret-import": secretImport,
  "secret-delete": secretDelete,
};

const COMMANDS: Record<string, (profileId: string, deps: CliDeps) => Promise<void>> = {
  "chatgpt-import": chatgptImport,
  "chatgpt-status": chatgptStatus,
  "chatgpt-logout": chatgptLogout,
};

export async function main(argv: string[], deps: CliDeps = defaultDeps()): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "adopt-projects") {
    let projectKey: string | undefined;
    let dryRun = false;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--dry-run" && !dryRun) dryRun = true;
      else if (rest[i] === "--project" && !projectKey && rest[i + 1] && !rest[i + 1]!.startsWith("--")) projectKey = rest[++i];
      else { deps.stderr(USAGE); return 2; }
    }
    try {
      const adoption = deps.adoption?.();
      if (dryRun && !adoption) useReadOnlyDb();
      const results = await adoptProjects(adoption ?? productionAdoptionDeps(deps), { projectKey, dryRun });
      for (const result of results) deps.stdout(`${result.projectKey}: ${result.outcome}${result.modelNotCarried ? "; model not carried" : ""}; ${STAGE_NAMES.map(stage => `${stage}=${result.stages[stage].model} (${result.stages[stage].source})`).join("; ")}`);
      return 0;
    } catch (error) {
      const message = error instanceof Error && ["run adopt-env first", "unknown project"].includes(error.message) ? error.message : "unexpected failure";
      deps.stderr(`adopt-projects failed: ${message}`);
      return 1;
    }
  }
  if (command === "adopt-env") {
    if (rest.length) { deps.stderr(USAGE); return 2; }
    try { adoptEnv(deps); return 0; }
    catch (error) {
      deps.stderr(`adopt-env failed: ${error instanceof CliError || error instanceof EnvironmentCredentialError ? error.message : "unexpected failure"}`);
      return 1;
    }
  }
  const secretRun = command ? SECRET_COMMANDS[command] : undefined;
  if (secretRun) {
    // Only `--ref <ref>` is accepted, so a value can never ride on argv; an invalid ref is never echoed.
    const ref = rest[1];
    if (rest.length !== 2 || rest[0] !== "--ref" || ref === undefined || !MODEL_ACCOUNT_REF_PATTERN.test(ref)) {
      deps.stderr(rest.length === 2 && rest[0] === "--ref" ? `${command} failed: ${SECRET_FAILURES.invalid_ref}` : USAGE);
      return rest.length === 2 && rest[0] === "--ref" ? 1 : 2;
    }
    try {
      await secretRun(ref, deps);
      return 0;
    } catch (err) {
      deps.stderr(`ref=${ref} ${command} failed: ${err instanceof SafeError ? err.message : "unexpected failure"}`);
      return 1;
    }
  }
  const run = command ? COMMANDS[command] : undefined;
  // Only `--profile <id>` is accepted, so a record can never ride on argv.
  if (!run || rest.length !== 2 || rest[0] !== "--profile" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(rest[1] ?? "")) {
    deps.stderr(USAGE);
    return 2;
  }
  const profileId = rest[1] as string;
  try {
    await run(profileId, deps);
    return 0;
  } catch (err) {
    deps.stderr(`profile=${profileId} ${command} failed: ${err instanceof SafeError ? err.message : "unexpected failure"}`);
    return 1;
  }
}

async function readProcessStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export function defaultDeps(): CliDeps {
  return {
    store: operatorStore,
    hostId: () => orchestratorHostId(),
    planSequence: (id) => latestPlanSequence(id),
    getProfile: getAccountProfile,
    requestRefresh: (id) => requestChatGptPlanRefresh(id),
    readState: (id) => readChatGptPlanState(id),
    secrets: () => createModelProtectedSecrets({ env: process.env }),
    fetch: (input, init) => fetch(input, init),
    readStdin: readProcessStdin,
    now: () => Date.now(),
    env: process.env,
    stdout: (l) => console.log(l),
    stderr: (l) => console.error(l),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}

function productionAdoptionDeps(deps: CliDeps): AdoptionDeps {
  return {
    getDefaults: getOrchestratorDefaults,
    getMappings,
    getProject: getProjectStageConfig,
    fingerprint: readStageInputsFingerprint,
    runnerMode: () => getRunnerMode().mode,
    async readRevision(mapping) {
      const scoped = await getScopedInstallationToken(deps.env.GITHUB_APP_ID ?? "", (deps.env.GITHUB_APP_PRIVATE_KEY ?? "").replace(/\\n/g, "\n"), mapping.owner, { repositories: [mapping.repo] });
      return getBranchSha(scoped.token, mapping.owner, mapping.repo, mapping.defaultBranch);
    },
    async readFile(mapping, path, revision) {
      const scoped = await getScopedInstallationToken(deps.env.GITHUB_APP_ID ?? "", (deps.env.GITHUB_APP_PRIVATE_KEY ?? "").replace(/\\n/g, "\n"), mapping.owner, { repositories: [mapping.repo] });
      return getDefaultBranchFileText(scoped.token, mapping.owner, mapping.repo, path, revision);
    },
    inspectReadiness(request, candidate) {
      return createAgentConfigAdminDeps({ githubAppId: deps.env.GITHUB_APP_ID ?? "", githubAppPrivateKey: (deps.env.GITHUB_APP_PRIVATE_KEY ?? "").replace(/\\n/g, "\n"), sessionImage: resolveDefaultRunnerImage(deps.env).image }).inspectReadiness(request, candidate);
    },
    write: (key, candidate, fingerprint) => { setProjectStageConfig(key, candidate, OPERATOR, fingerprint); },
  };
}
