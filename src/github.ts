import type { RepoMapping } from "./config.js";
import { GitHubApiError } from "./github-errors.js";
import { type ResolvedAgentSnapshotV1, type RunConfigV1, type RunCredentialsV1, buildRunConfig, encodeRunConfig, encodeTrustedRunConfig } from "./run-config.js";
import type { RetryPolicy } from "./pipeline/retry-backoff.js";
import { isChecksPermissionError } from "./checks-permission.js";

export interface DispatchInputs {
  /** Legacy mode: per-field issue data. */
  issue_id?: string;
  /**
   * Legacy mode: authoritative issue identifier. Envelope mode: display-only duplicate of
   * run_config.issue.identifier, read solely by the workflow's `run-name:` expression (which
   * cannot decode run_config) to title the Actions run with the ticket key.
   */
  issue_identifier?: string;
  issue_title?: string;
  issue_description?: string;
  /** Envelope mode: base64-encoded RunConfigV1 carrying all issue data. */
  run_config?: string;
  parent?: string;
  siblings?: string;
  dependencies?: string;
  /** When set, the workflow checks out the existing PR branch (gap-fill run). */
  pr_number?: string;
  /** Pin a Claude review to this head. */
  head_sha?: string;
  /**
   * Base branch the runner clones and the child PR targets. Only forwarded when it
   * differs from the workflow's declared default (feature-branch grouping); omitted
   * otherwise so target repos that haven't re-synced the workflow input don't 422.
   * In envelope mode this rides inside run_config.baseBranch instead.
   */
  base_branch?: string;
  /**
   * Explicit callback phase reported by the runner. In envelope mode rides inside run_config.
   */
  runner_phase?: "implementation" | "gap-analysis";
  /** Claude provider: 'anthropic' (default) or 'bedrock'. Only forwarded when set. */
  provider?: string;
  /** AWS region for Bedrock. Only forwarded when provider='bedrock'. */
  aws_region?: string;
  /** Cap on Claude turns per implement pass. Only forwarded when set on the mapping. */
  max_turns?: string;
  /** Cap on implement/review iterations. Only forwarded when set on the mapping. */
  max_iterations?: string;
  /** Per-project GitHub Actions job timeout in minutes. Only forwarded when set. */
  job_timeout_minutes?: string;
  /** Per-project branch-name prefix. Only forwarded when set on the mapping. */
  branch_prefix?: string;
  /** Optional skills repo (owner/repo or git URL) forwarded to the runner. Only forwarded when set. */
  skills_repo?: string;
  /** Comma-joined AI-Implement Profiles from the issue (Jira multi-select). Only forwarded when non-empty. */
  profiles?: string;
  /** Public base URL the runner should POST results back to. Empty when callback disabled. */
  runner_callback_url?: string;
  /** Signed run token authorizing the runner's callback POST. Empty when callback disabled. */
  run_token?: string;
  /** Signed reusable token authorizing step progress POSTs. Empty when progress callback disabled. */
  run_progress_token?: string;
  /** Signed single-use token authorizing a late publication credential mint. */
  run_publication_token?: string;
  /**
   * Overrides the runner container image the target workflow runs in. Only set
   * when the orchestrator has an explicit image to pin (a per-repo
   * `.ai-implement/image.yml` override, or an explicitly-set SESSION_IMAGE);
   * otherwise omitted so the workflow keeps its own image resolution.
   */
  runner_image?: string;
  /** Operator instruction forwarded from the /ai-implement PR comment. Legacy mode only; envelope mode carries this inside run_config. */
  comment_instruction?: string;
  /**
   * Secret-free Restate review-fix pilot attempt id (AII-782/AII-793), read by the workflow's
   * `run-name:` before any step runs and cross-validated there against `run_config.reviewFix.attemptId`
   * (`workflows/claude-implement.yml` "Validate attempt correlation" step). Must match exactly —
   * absent on every non-pilot dispatch. See `src/workflow-probe.ts`'s `supportsAttemptCorrelation`
   * for detecting whether a target repo's synced workflow declares this input.
   */
  run_attempt_token?: string;
}

/**
 * Identity-resolution confidence for a `workflow_dispatch` POST, populated only when the
 * caller opts in via `returnRunDetails` (AII-778). `"accepted"` means GitHub started (or, on
 * a plain 204, plausibly started) the run. `"rejected"` is a definite 4xx application-level
 * refusal — safe to treat as "did not happen". `"unknown"` covers everything in between: a
 * transport failure before any response arrived, an unparseable or repo-mismatched 200 body,
 * or a 5xx — GitHub may or may not have started the run, so a caller must not blindly retry
 * the same POST on this outcome.
 */
export type DispatchOutcome = "accepted" | "rejected" | "unknown";

export interface DispatchResult {
  success: boolean;
  status: number;
  error?: string;
  /** Only set when the dispatch was made with `returnRunDetails: true`. */
  outcome?: DispatchOutcome;
  /** Exact run id, populated only for a 200 response whose body validated against the requested repo. */
  runId?: number;
  /** Exact run URL, populated only for a 200 response whose body validated against the requested repo. */
  runUrl?: string;
}

/**
 * `workflow_dispatch` inputs that an older synced `claude-implement.yml` still declares but a
 * newer template drops, because their values now ride inside `run_config` instead.
 * Envelope builders omit the phase and callback URL inputs; KG dispatches still send
 * the display-only `issue_identifier`. `postWorkflowDispatch` strips whichever of these a 422 names and
 * retries — **at most once**, regardless of what the retry's own response says — so the
 * orchestrator can serve both template generations until every target repo has re-synced.
 * `issue_identifier` joined this list for the same reason (AII-656): on the envelope contract
 * it is a display-only duplicate of `run_config.issue.identifier`, so a target repo that hasn't
 * re-synced can drop it without losing anything; the `run_config` guard below keeps it
 * authoritative on the legacy contract, where no duplicate exists.
 */
export const ENVELOPE_OPTIONAL_INPUTS = ["runner_phase", "runner_callback_url", "issue_identifier"] as const;

/**
 * Extracts the quoted input names from a GitHub "unexpected inputs" rejection so the caller can
 * match them exactly — never by substring — against `ENVELOPE_OPTIONAL_INPUTS`. GitHub returns
 * either the bare text `Unexpected inputs provided: ["runner_phase"]` or a JSON envelope
 * `{"message":"Unexpected inputs provided: [\"runner_phase\"]","documentation_url":"..."}`; in
 * the JSON case the message's escaped quotes must be decoded before scanning for quoted tokens,
 * or every extracted name would carry a trailing backslash and never match. `JSON.parse` handles
 * that decoding; the raw-text case is left as-is when parsing fails (it isn't JSON to begin with).
 */
function extractUnexpectedInputNames(body: string): Set<string> {
  let text = body;
  try {
    const parsed = JSON.parse(body) as { message?: unknown };
    if (typeof parsed.message === "string") text = parsed.message;
  } catch {
    // Not a JSON body — use the raw text as-is.
  }
  const names = new Set<string>();
  for (const match of text.matchAll(/"([^"]*)"/g)) {
    names.add(match[1]);
  }
  return names;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates a parsed 200 run-details body against the repo the dispatch actually targeted,
 * per the issue's "validate response IDs/URLs against requested repo" requirement. `html_url`
 * must always match `https://github.com/{owner}/{repo}/actions/runs/{id}`; if the body also
 * carries a `repository` field (string `"owner/repo"` or an object with `full_name`), that
 * must agree too. GitHub documents `workflow_run_id` and `run_url` for dispatch responses;
 * retain historical `id`/`run` payload support, but reject conflicting identity fields or URLs.
 * https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event
 */
function extractDispatchRunIdentity(
  body: unknown,
  owner: string,
  repo: string,
): { runId: number; runUrl: string } | null {
  if (!isPlainRecord(body)) return null;
  const run = isPlainRecord(body.run) ? body.run : body;

  const id = run.workflow_run_id !== undefined ? run.workflow_run_id : run.id;
  const htmlUrl = run.html_url;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return null;
  if (run.id !== undefined && run.id !== id) return null;
  if (typeof htmlUrl !== "string") return null;

  const expectedRepo = `${owner}/${repo}`;
  if (htmlUrl !== `https://github.com/${expectedRepo}/actions/runs/${id}`) return null;
  if (run.run_url !== undefined && run.run_url !== `https://api.github.com/repos/${expectedRepo}/actions/runs/${id}`) return null;

  const repository = run.repository;
  if (repository !== undefined) {
    const fullName = typeof repository === "string"
      ? repository
      : (isPlainRecord(repository) && typeof repository.full_name === "string" ? repository.full_name : undefined);
    if (fullName !== expectedRepo) return null;
  }

  return { runId: id, runUrl: htmlUrl };
}

async function parseDispatchRunDetails(res: Response, owner: string, repo: string): Promise<DispatchResult> {
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { success: true, status: 200, outcome: "unknown" };
  }
  const identity = extractDispatchRunIdentity(body, owner, repo);
  if (!identity) return { success: true, status: 200, outcome: "unknown" };
  return { success: true, status: 200, outcome: "accepted", runId: identity.runId, runUrl: identity.runUrl };
}

/**
 * Posts one `workflow_dispatch` request. `returnRunDetails` is opt-in (default off) so every
 * existing caller of `dispatchWorkflow`/`postWorkflowDispatch` keeps its established
 * `success`/`status`/`error` shape and throw-on-transport-failure behavior byte-for-byte
 * (AII-778 constraint) — the new `return_run_details` body field and `outcome`/`runId`/`runUrl`
 * fields only appear when a caller explicitly asks for them.
 */
async function postDispatchOnce(
  token: string,
  owner: string,
  repo: string,
  workflowFile: string,
  ref: string,
  inputs: DispatchInputs,
  opts?: { returnRunDetails?: boolean },
): Promise<DispatchResult> {
  const returnRunDetails = opts?.returnRunDetails === true;
  const url = `https://api.github.com/repos/${owner}/${repo}/actions/workflows/${workflowFile}/dispatches`;

  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: ghHeaders(token),
      body: JSON.stringify({ ref, inputs, ...(returnRunDetails ? { return_run_details: true } : {}) }),
      signal: defaultFetchSignal(),
    });
  } catch (err) {
    // Legacy callers (returnRunDetails unset) keep the established behavior of letting a
    // transport failure propagate as a rejected promise. A pilot caller that opted into
    // returnRunDetails gets it back as outcome: "unknown" instead — a lost response is not
    // proof of rejection, so a caller guarding against a repeat POST must see "unknown", not
    // a thrown error indistinguishable from any other failure.
    if (!returnRunDetails) throw err;
    return {
      success: false,
      status: 0,
      error: err instanceof Error ? err.message : String(err),
      outcome: "unknown",
    };
  }

  if (res.status === 204) {
    return returnRunDetails ? { success: true, status: 204, outcome: "accepted" } : { success: true, status: 204 };
  }

  if (res.status === 200) {
    return returnRunDetails ? parseDispatchRunDetails(res, owner, repo) : { success: true, status: 200 };
  }

  const body = await res.text();
  if (!returnRunDetails) return { success: false, status: res.status, error: body };
  // A definite 4xx application rejection is "rejected" — safe to treat as "did not happen".
  // Anything else (5xx, or an unrecognised status) is "unknown": GitHub may have started the
  // run before failing to report it cleanly.
  const outcome: DispatchOutcome = res.status >= 400 && res.status < 500 ? "rejected" : "unknown";
  return { success: false, status: res.status, error: body, outcome };
}

const GH_HEADERS = {
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "linear-dispatch-worker",
} as const;

function ghHeaders(token: string): Record<string, string> {
  return { ...GH_HEADERS, Authorization: `Bearer ${token}` };
}

// Unauthenticated reads (token: null) are limited to 60 req/hour per IP by GitHub.
// Use only for public source-repo reads where no App installation covers the owner.
export function srcHeaders(token: string | null): Record<string, string> {
  if (token === null) return { ...GH_HEADERS };
  return { ...GH_HEADERS, Authorization: `Bearer ${token}` };
}

/** Returns a fresh AbortSignal that cancels after FETCH_TIMEOUT_MS (default 60 s). */
export function defaultFetchSignal(): AbortSignal {
  return AbortSignal.timeout(Number(process.env.FETCH_TIMEOUT_MS) || 60_000);
}

/**
 * Returns the provider-related dispatch inputs for a mapping. Only adds
 * fields when the mapping opts into Bedrock — mappings that stay on the
 * default Anthropic provider receive an empty object so the dispatch payload
 * remains backward-compatible with workflow versions that haven't been updated.
 */
export function providerDispatchFields(
  mapping: RepoMapping,
): Pick<DispatchInputs, "provider" | "aws_region"> {
  if (mapping.provider === "bedrock") {
    return {
      provider: "bedrock",
      ...(mapping.awsRegion ? { aws_region: mapping.awsRegion } : {}),
    };
  }
  return {};
}

/**
 * Returns the cap-related dispatch inputs for a mapping. Each field is only
 * included when set on the mapping (non-null), so default repos keep
 * dispatching to workflow templates that haven't been re-synced with the new
 * inputs. Values are stringified because workflow_dispatch inputs are strings.
 */
export function capDispatchFields(
  mapping: RepoMapping,
): Pick<DispatchInputs, "max_turns" | "max_iterations" | "job_timeout_minutes"> {
  const fields: Pick<DispatchInputs, "max_turns" | "max_iterations" | "job_timeout_minutes"> = {};
  if (mapping.maxTurns != null) fields.max_turns = String(mapping.maxTurns);
  if (mapping.maxIterations != null) fields.max_iterations = String(mapping.maxIterations);
  if (mapping.maxJobMinutes != null) fields.job_timeout_minutes = String(mapping.maxJobMinutes);
  return fields;
}

/**
 * Cap env vars for the runner process (Fly/local execution modes), where caps
 * arrive via container env rather than workflow inputs. Job timeout is omitted
 * because it controls the GitHub Actions job, not the runner.
 */
export function capRunnerEnv(mapping: RepoMapping): Record<string, string> {
  const env: Record<string, string> = {};
  if (mapping.maxTurns != null) env.AI_IMPLEMENT_MAX_TURNS = String(mapping.maxTurns);
  if (mapping.maxIterations != null) env.AI_IMPLEMENT_MAX_ITERATIONS = String(mapping.maxIterations);
  return env;
}

/**
 * Branch-prefix dispatch input for a mapping. Only included when the mapping
 * configures a prefix, so default repos keep dispatching to workflow templates
 * that haven't been re-synced with the new input.
 */
export function branchPrefixDispatchFields(
  mapping: RepoMapping,
): Pick<DispatchInputs, "branch_prefix"> {
  return mapping.branchPrefix ? { branch_prefix: mapping.branchPrefix } : {};
}

/**
 * Branch-prefix env var for the runner process (Fly/local execution modes),
 * where the prefix arrives via container env rather than a workflow input.
 */
export function branchPrefixRunnerEnv(mapping: RepoMapping): Record<string, string> {
  return mapping.branchPrefix ? { AI_IMPLEMENT_BRANCH_PREFIX: mapping.branchPrefix } : {};
}

/**
 * Skills-repo dispatch input for a mapping. Only included when the mapping
 * configures a skills repo, so default repos keep dispatching to workflow
 * templates that haven't been re-synced with the new input.
 */
export function skillsRepoDispatchFields(
  mapping: RepoMapping,
): Pick<DispatchInputs, "skills_repo"> {
  return mapping.skillsRepo ? { skills_repo: mapping.skillsRepo } : {};
}

/**
 * Skills-repo env var for the runner process (Fly/local execution modes),
 * where the value arrives via container env rather than a workflow input.
 */
export function skillsRepoRunnerEnv(mapping: RepoMapping): Record<string, string> {
  return mapping.skillsRepo ? { AI_IMPLEMENT_SKILLS_REPO: mapping.skillsRepo } : {};
}

/**
 * Profiles dispatch input for an issue. Unlike the mapping-scoped fields above,
 * profiles are per-ISSUE (the Jira "AI-Implement Profiles" multi-select on the
 * ticket). Only included when the issue carries at least one profile, so default
 * repos keep dispatching to workflow templates that haven't been re-synced with
 * the new input.
 */
export function profilesDispatchFields(
  issue: { profiles?: string[] },
): Pick<DispatchInputs, "profiles"> {
  return issue.profiles && issue.profiles.length > 0
    ? { profiles: issue.profiles.join(",") }
    : {};
}

/**
 * Profiles env var for the runner process (Fly/local execution modes), where
 * the value arrives via container env rather than a workflow input.
 */
export function profilesRunnerEnv(issue: { profiles?: string[] }): Record<string, string> {
  return issue.profiles && issue.profiles.length > 0
    ? { AI_IMPLEMENT_PROFILES: issue.profiles.join(",") }
    : {};
}

/**
 * Assignee-name env var for the runner process (Fly/local execution modes),
 * where the value arrives via container env rather than a workflow input.
 * Envelope-only otherwise: `assignee` has never existed as a workflow_dispatch
 * input in any synced version of claude-implement.yml (unlike `profiles`, which
 * predates the envelope), so there is no legacy-contract dispatch field for it —
 * adding one would 422 every legacy-contract dispatch for an assigned ticket,
 * which is the common case.
 */
export function assigneeRunnerEnv(issue: { assigneeName?: string }): Record<string, string> {
  return issue.assigneeName ? { AI_IMPLEMENT_ASSIGNEE_NAME: issue.assigneeName } : {};
}

export interface EnvelopeDispatchOpts {
  modelPrices?: RunConfigV1["modelPrices"];
  modelFallbacks?: RunConfigV1["modelFallbacks"];
  runnerPhase: "implementation" | "gap-analysis" | "planning" | "kg-refresh";
  baseBranch?: string;
  runnerCallbackUrl?: string;
  runToken?: string;
  /** Include for implementation/gap-analysis; omit for planning (no progress token). */
  runProgressToken?: string;
  /** Include only when the target workflow advertises publication-token support. */
  runPublicationToken?: string;
  /** True only when the exact workflow/ref reported `supportsPrivateRunConfig === true` (AII-983).
   *  The result/progress/publication bearers then ride inside `run_config.credentials` (trusted
   *  encoder) and are NOT duplicated as top-level inputs; `run_token` is sent as "". Absent/false
   *  keeps the generic envelope plus masked top-level token inputs. */
  privateTransport?: boolean;
  /** Extra typed private credentials. Only `modelAuthGrant`, `modelAuthContext`, `executionPolicy` and `attemptToken` are carried; supplied
   *  result/progress/publication bearers are ignored in favour of the minted token options.
   *  Requires `privateTransport: true`; supplying it without capability throws rather than
   *  dropping or downgrading it. */
  credentials?: RunCredentialsV1;
  /** Frozen stage snapshot from a managed `launch` decision; rides in `run_config.agentConfig`. */
  agentConfig?: ResolvedAgentSnapshotV1;
  repoPromptFiles?: "ignore";
  runnerImage?: string | null;
  reviewOnly?: RunConfigV1["reviewOnly"];
  prNumber?: string;
  /** Operator instruction forwarded from an /ai-implement PR comment. Rides inside run_config. */
  commentInstruction?: string;
  planningContext?: { parent?: string; siblings?: string; dependencies?: string };
  /** True when this is a grouping parent's own closing-work dispatch. Threads into the runner
   *  so push.ts can finalize cleanly when the agent produces no changes (Case B). */
  groupingParent?: boolean;
  /** Global retry/backoff policy and reviewer turn cap. Passed explicitly by the caller
   *  (getRetryPolicy()) rather than fetched here, so this function stays free of a
   *  database import. Required (nullable) so every call site states its intent
   *  rather than silently omitting it: planning and kg-refresh pass `null` and get
   *  nothing stamped (neither has a retry loop); implementation/gap-analysis pass the
   *  policy, falling back to DEFAULT_RETRY_POLICY only if that itself is null — the
   *  GHA path agrees with Fly and local, which both require this field. */
  retryPolicy: RetryPolicy | null;
}

/**
 * Assembles the envelope dispatch payload for target repos that have
 * re-synced to the envelope-style workflow contract. Issue fields, caps,
 * branchPrefix, skillsRepo, and baseBranch ride inside run_config; only the
 * pass-through inputs (tokens, provider, image, timeout) stay top-level so
 * the GHA workflow can ::add-mask:: the tokens before unpacking the envelope.
 */
/** Fail-closed guard for supplied private credentials (AII-983): protected transport must never be
 *  dropped or downgraded, so an unsupported/unprobeable reader aborts the dispatch before launch. */
export function assertPrivateTransportForCredentials(
  credentials: RunCredentialsV1 | undefined,
  capabilities: { supportsPrivateRunConfig?: boolean },
  target: string,
): void {
  if (credentials !== undefined && capabilities.supportsPrivateRunConfig !== true) {
    throw new Error(
      `protected run transport requires supportsPrivateRunConfig on ${target}; refusing to drop or downgrade private credentials — re-sync workflows`,
    );
  }
}

/** Fail-closed guard for the ephemeral full-access policy (AII-1437): an old workflow's credentials validator would
 *  drop or reject the unknown field, so a workflow without the capability marker aborts the dispatch before launch. */
export function assertExecutionPolicyCapability(
  credentials: RunCredentialsV1 | undefined,
  capabilities: { supportsExecutionPolicy?: boolean },
  target: string,
): void {
  if (credentials?.executionPolicy !== undefined && capabilities.supportsExecutionPolicy !== true) {
    throw new Error(
      `ephemeral execution policy requires the github-hosted-execution-policy-v2 capability on ${target}; refusing to launch without it — re-sync workflows`,
    );
  }
}

/** Only the non-callback private fields a caller may supply. Result/progress/publication bearers are
 *  orchestrator-minted and phase-scoped, so a supplied copy is never carried over. */
function suppliedNonBearerCredentials(credentials: RunCredentialsV1 | undefined): Partial<RunCredentialsV1> {
  return {
    ...(credentials?.attemptToken !== undefined ? { attemptToken: credentials.attemptToken } : {}),
    ...(credentials?.modelAuthGrant !== undefined ? { modelAuthGrant: credentials.modelAuthGrant } : {}),
    ...(credentials?.modelAuthContext !== undefined ? { modelAuthContext: credentials.modelAuthContext } : {}),
    ...(credentials?.executionPolicy !== undefined ? { executionPolicy: credentials.executionPolicy } : {}),
  };
}

export function buildEnvelopeDispatchInputs(
  mapping: RepoMapping,
  issue: { id: string; identifier: string; title: string; description?: string | null; profiles?: string[]; assigneeName?: string },
  opts: EnvelopeDispatchOpts,
): DispatchInputs {
  const isPrivate = opts.privateTransport === true;
  if (opts.credentials !== undefined && !isPrivate) {
    throw new Error(
      "protected run transport requires supportsPrivateRunConfig on the target workflow; refusing to drop or downgrade private credentials",
    );
  }
  const issuesPublication = opts.runnerPhase !== "planning" && opts.runnerPhase !== "kg-refresh";
  const credentials: RunCredentialsV1 | undefined = isPrivate
    ? {
        version: 1,
        ...(opts.runToken ? { resultToken: opts.runToken } : {}),
        ...(opts.runProgressToken ? { progressToken: opts.runProgressToken } : {}),
        ...(issuesPublication && opts.runPublicationToken ? { publicationToken: opts.runPublicationToken } : {}),
        ...suppliedNonBearerCredentials(opts.credentials),
      }
    : undefined;
  const runConfig = buildRunConfig({ ...opts, issue, mapping, credentials });

  return {
    run_config: credentials !== undefined ? encodeTrustedRunConfig(runConfig) : encodeRunConfig(runConfig),
    // Display-only duplicate: run-name: is evaluated before any step runs, so it cannot
    // decode run_config. The shared 422 retry (ENVELOPE_OPTIONAL_INPUTS) strips this on a
    // template that predates the declaration.
    issue_identifier: issue.identifier,
    // Private transport: bearers live only in run_config.credentials; "" keeps the (required)
    // top-level input present for readers that predate the private namespace.
    run_token: isPrivate ? "" : opts.runToken ?? "",
    ...(!isPrivate && opts.runProgressToken !== undefined ? { run_progress_token: opts.runProgressToken } : {}),
    ...(!isPrivate && issuesPublication && opts.runPublicationToken !== undefined
      ? { run_publication_token: opts.runPublicationToken }
      : {}),
    ...providerDispatchFields(mapping),
    ...(mapping.maxJobMinutes != null ? { job_timeout_minutes: String(mapping.maxJobMinutes) } : {}),
    ...(opts.runnerImage ? { runner_image: opts.runnerImage } : {}),
  };
}

/**
 * True when the encoded envelope carries a managed stage snapshot or model-auth grant. Raw
 * parse only (no validation, nothing logged): an unparseable value is treated as legacy.
 */
function isManagedRunConfig(encoded: string): boolean {
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64").toString("utf-8")) as Record<string, unknown> | null;
    if (parsed === null || typeof parsed !== "object") return false;
    const creds = parsed.credentials as Record<string, unknown> | null | undefined;
    return parsed.agentConfig !== undefined || (creds !== null && typeof creds === "object" && creds.modelAuthGrant !== undefined);
  } catch {
    return false;
  }
}

/**
 * Posts a `workflow_dispatch`, with a bounded strip-and-retry for older templates: **at most
 * two requests, ever.** On a 422 whose body matches `/unexpected inputs/i` and names — by exact
 * match, never substring — at least one `ENVELOPE_OPTIONAL_INPUTS` member that is present in
 * `inputs`, and only when `inputs.run_config` is a non-empty string, it strips exactly the named
 * members and posts once more. Whatever that second request returns — success, a different 422,
 * the same 422 again — is returned as-is; there is no third request. A target repo whose 422
 * keeps naming a *different* declared-but-unhandled input across requests would otherwise chain
 * indefinitely, since each response only proves what the target rejected on that specific
 * payload, not what it will accept next.
 *
 * The `run_config` guard matters: on the legacy contract `runner_phase`/`runner_callback_url`
 * are authoritative issue data, not compatibility duplicates, so stripping them there would run
 * a gap-fill as an implementation. The guard requires a non-empty string — `run_config: ""`
 * must not count as "envelope present" and authorize a strip.
 *
 * Name matching is exact against the quoted tokens in the rejection body (via
 * `extractUnexpectedInputNames`), not `body.includes(name)` — a rejection naming
 * `runner_phase_extra` or `extra_runner_callback_url` must not be mistaken for a match on
 * `runner_phase` or `runner_callback_url`.
 */
export async function postWorkflowDispatch(opts: {
  token: string;
  owner: string;
  repo: string;
  workflowFile: string;
  ref: string;
  inputs: DispatchInputs;
  /** Opt-in: requests `return_run_details` and populates `outcome`/`runId`/`runUrl` (AII-778). */
  returnRunDetails?: boolean;
}): Promise<DispatchResult> {
  const dispatchOnceOpts = { returnRunDetails: opts.returnRunDetails };
  const first = await postDispatchOnce(opts.token, opts.owner, opts.repo, opts.workflowFile, opts.ref, opts.inputs, dispatchOnceOpts);
  if (first.success) return first;
  if (first.status !== 422 || !/unexpected inputs/i.test(first.error ?? "")) return first;
  if (!opts.inputs.run_config) return first;
  // A managed run never degrades to a legacy shape: a rejected input is a hard failure.
  if (isManagedRunConfig(opts.inputs.run_config)) return first;

  const rejectedNames = extractUnexpectedInputNames(first.error ?? "");
  const namesToStrip = ENVELOPE_OPTIONAL_INPUTS.filter(
    (name) => opts.inputs[name] !== undefined && rejectedNames.has(name),
  );
  if (namesToStrip.length === 0) return first;

  const strippedInputs: DispatchInputs = { ...opts.inputs };
  for (const name of namesToStrip) delete strippedInputs[name];
  console.log(
    `[dispatch] ${opts.owner}/${opts.repo}/${opts.workflowFile} does not declare ${namesToStrip.join(", ")} (re-sync workflows); retrying without`,
  );
  return postDispatchOnce(opts.token, opts.owner, opts.repo, opts.workflowFile, opts.ref, strippedInputs, dispatchOnceOpts);
}

export async function dispatchWorkflow(
  token: string,
  mapping: RepoMapping,
  inputs: DispatchInputs,
  opts?: { returnRunDetails?: boolean },
): Promise<DispatchResult> {
  return postWorkflowDispatch({
    token,
    owner: mapping.owner,
    repo: mapping.repo,
    workflowFile: mapping.workflowFile,
    ref: mapping.defaultBranch,
    inputs,
    returnRunDetails: opts?.returnRunDetails,
  });
}

/**
 * Posts a comment on a pull request (or issue — GitHub's comment API is unified).
 * Used to notify the commenter when the orchestrator cannot locate a dispatch record.
 */
export async function postPrComment(
  token: string,
  owner: string,
  repo: string,
  prNumber: number,
  body: string,
): Promise<void> {
  const url = `https://api.github.com/repos/${owner}/${repo}/issues/${prNumber}/comments`;
  const res = await fetch(url, {
    method: "POST",
    headers: ghHeaders(token),
    body: JSON.stringify({ body }),
    signal: defaultFetchSignal(),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`postPrComment failed: HTTP ${res.status}: ${text}`);
  }
}

/** A PR/issue comment. Author and timestamps are optional: callers that only need `id`/`body` ignore them. */
export interface PrComment {
  id: number;
  body: string;
  user?: { login: string; type?: string };
  htmlUrl?: string;
  createdAt?: string;
  updatedAt?: string;
}

/**
 * Lists all comments on a PR/issue (unified GitHub comment API), paginated to
 * completion via the response's `Link: rel="next"` header — a PR with more than
 * 100 comments before the sticky one must still be found, or `postOrUpdateStickyComment`
 * duplicates it instead of updating it in place. Used to find a previously-posted
 * sticky comment to update in place. By default a non-OK page ends the walk and returns
 * what was read so far; pass `{ strict: true }` when the caller must not mistake an
 * unreadable page for an empty list (the call then throws so the step can retry).
 */
export async function listPrComments(
  token: string,
  owner: string,
  repo: string,
  prNumber: number,
  options: { strict?: boolean } = {},
): Promise<PrComment[]> {
  const comments: PrComment[] = [];
  let url: string | null = `https://api.github.com/repos/${owner}/${repo}/issues/${prNumber}/comments?per_page=100`;
  while (url) {
    const res: Response = await fetch(url, { headers: ghHeaders(token), signal: defaultFetchSignal() });
    // Strict readers must not mistake an unreadable list for an empty one: throw so the caller retries.
    if (!res.ok) {
      if (options.strict) throw new Error(`listPrComments: ${owner}/${repo}#${prNumber} comments unreadable (HTTP ${res.status})`);
      break;
    }
    const data = (await res.json()) as Array<{ id: number; body?: string; user?: { login?: string; type?: string } | null; html_url?: string; created_at?: string; updated_at?: string }>;
    comments.push(...data.map((c) => ({
      id: c.id,
      body: c.body ?? "",
      ...(c.user?.login ? { user: { login: c.user.login, ...(c.user.type ? { type: c.user.type } : {}) } } : {}),
      ...(c.html_url ? { htmlUrl: c.html_url } : {}),
      ...(c.created_at ? { createdAt: c.created_at } : {}),
      ...(c.updated_at ? { updatedAt: c.updated_at } : {}),
    })));
    url = parseLinkNext(res.headers.get("link"));
  }
  return comments;
}

/**
 * Updates the body of an existing PR/issue comment.
 */
export async function updatePrComment(
  token: string,
  owner: string,
  repo: string,
  commentId: number,
  body: string,
): Promise<void> {
  const url = `https://api.github.com/repos/${owner}/${repo}/issues/comments/${commentId}`;
  const res = await fetch(url, {
    method: "PATCH",
    headers: ghHeaders(token),
    body: JSON.stringify({ body }),
    signal: defaultFetchSignal(),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`updatePrComment failed: HTTP ${res.status}: ${text}`);
  }
}

/**
 * Posts `body` as a new PR comment, or edits a prior one in place when a comment
 * already starts with `markerPrefix` — e.g. a stable "## kg-refresh dry-run" heading
 * whose trailing sha changes on every push, so the match is a prefix, not exact text.
 */
export async function postOrUpdateStickyComment(
  token: string,
  owner: string,
  repo: string,
  prNumber: number,
  markerPrefix: string,
  body: string,
): Promise<void> {
  const comments = await listPrComments(token, owner, repo, prNumber);
  const existing = comments.find((c) => c.body.startsWith(markerPrefix));
  if (existing) {
    await updatePrComment(token, owner, repo, existing.id, body);
  } else {
    await postPrComment(token, owner, repo, prNumber, body);
  }
}

/**
 * Sets a commit status (the legacy Statuses API, not a check-run — no check-run
 * creation exists in this codebase yet). Requires the App's `statuses: write`
 * permission on the target repo; callers gate on that grant before calling.
 */
export async function setCommitStatus(
  token: string,
  owner: string,
  repo: string,
  sha: string,
  opts: { state: "success" | "failure" | "pending" | "error"; context: string; description?: string; targetUrl?: string },
): Promise<void> {
  const url = `https://api.github.com/repos/${owner}/${repo}/statuses/${sha}`;
  const res = await fetch(url, {
    method: "POST",
    headers: ghHeaders(token),
    body: JSON.stringify({
      state: opts.state,
      context: opts.context,
      ...(opts.description ? { description: opts.description } : {}),
      ...(opts.targetUrl ? { target_url: opts.targetUrl } : {}),
    }),
    signal: defaultFetchSignal(),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`setCommitStatus failed: HTTP ${res.status}: ${text}`);
  }
}

/**
 * Lists the changed file paths of a PR, following `Link: rel="next"` across pages (AII-639)
 * so a guard-relevant path past the first 100 files is still seen. Throws on a non-OK page so
 * the webhook can report `files_fetch_failed` rather than treating it as "no change".
 */
export async function listPullRequestFiles(
  token: string,
  owner: string,
  repo: string,
  prNumber: number,
): Promise<string[]> {
  // Follows `Link: rel="next"` like listPrComments (AII-639): a guard-relevant file past the
  // first 100 must not be treated as "no guard-relevant change".
  const files: string[] = [];
  let url: string | null = `https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}/files?per_page=100`;
  while (url) {
    const res: Response = await fetch(url, { headers: ghHeaders(token), signal: defaultFetchSignal() });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`listPullRequestFiles failed: HTTP ${res.status}: ${text}`);
    }
    const data = (await res.json()) as Array<{ filename?: string }>;
    files.push(...data.map((f) => f.filename).filter((f): f is string => typeof f === "string"));
    url = parseLinkNext(res.headers.get("link"));
  }
  return files;
}

/**
 * SHAs of the commits on a PR, oldest first (the head is last). Follows `Link: rel="next"`;
 * GitHub caps the list at 250 commits. Throws on a non-OK response so a caller never reads
 * a failed call as "no commits".
 */
export async function listPullRequestCommits(
  token: string,
  owner: string,
  repo: string,
  prNumber: number,
): Promise<string[]> {
  const shas: string[] = [];
  let url: string | null = `https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}/commits?per_page=100`;
  while (url) {
    const res: Response = await fetch(url, { headers: ghHeaders(token), signal: defaultFetchSignal() });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`listPullRequestCommits failed: HTTP ${res.status}: ${text}`);
    }
    const data = (await res.json()) as Array<{ sha?: string }>;
    shas.push(...data.map((c) => c.sha).filter((c): c is string => typeof c === "string"));
    url = parseLinkNext(res.headers.get("link"));
  }
  return shas;
}

/**
 * Returns the commit SHA a branch points at, or null if the branch does not exist.
 */
export async function getBranchSha(
  token: string,
  owner: string,
  repo: string,
  branch: string,
): Promise<string | null> {
  // Encode each path segment but preserve the "/" separators — feature branch names
  // like "ai-implement/feature/ool-78" are multi-segment refs; encodeURIComponent on
  // the whole string would turn the slashes into %2F and the ref lookup would 404.
  const encodedBranch = branch.split("/").map(encodeURIComponent).join("/");
  const url = `https://api.github.com/repos/${owner}/${repo}/git/ref/heads/${encodedBranch}`;
  const res = await fetch(url, { headers: ghHeaders(token), signal: defaultFetchSignal() });
  if (res.status === 404) return null;
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new GitHubApiError({
      status: res.status,
      path: `/repos/${owner}/${repo}/git/ref/heads/${encodedBranch}`,
      bodyText: body,
      message: `getBranchSha(${branch}) failed: HTTP ${res.status}: ${body}`,
    });
  }
  const data = (await res.json()) as { object?: { sha?: unknown } };
  const sha = data.object?.sha;
  if (typeof sha !== "string") {
    throw new Error(`getBranchSha(${branch}) returned an unexpected shape`);
  }
  return sha;
}

/**
 * Downloads a repository tree at `ref` as a gzipped tarball.
 */
export async function fetchRepoTarball(
  token: string | null,
  owner: string,
  repo: string,
  ref: string,
): Promise<Buffer> {
  const url = `https://api.github.com/repos/${owner}/${repo}/tarball/${ref}`;
  const res = await fetch(url, { headers: srcHeaders(token), signal: defaultFetchSignal() });
  if (!res.ok) {
    throw new Error(`fetchRepoTarball failed: HTTP ${res.status}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Ensures `branch` exists on the remote, creating it from `fromBranch`'s current
 * head if missing. Idempotent: a no-op when the branch already exists, and tolerant
 * of a 422 race (another caller created it between the check and the create).
 */
export async function ensureBranchExists(
  token: string,
  owner: string,
  repo: string,
  branch: string,
  fromBranch: string,
): Promise<void> {
  const existing = await getBranchSha(token, owner, repo, branch);
  if (existing !== null) return;

  const fromSha = await getBranchSha(token, owner, repo, fromBranch);
  if (fromSha === null) {
    throw new Error(`ensureBranchExists: base branch "${fromBranch}" does not exist in ${owner}/${repo}`);
  }

  const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/git/refs`, {
    method: "POST",
    headers: ghHeaders(token),
    body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: fromSha }),
    signal: defaultFetchSignal(),
  });
  if (res.status === 201) return;
  const body = await res.text().catch(() => "");
  // 422 with "Reference already exists" = lost a creation race — treat as success.
  // Any other 422 (invalid SHA, malformed ref) is a real error and must surface.
  if (res.status === 422 && /already exists/i.test(body)) return;
  throw new GitHubApiError({
    status: res.status,
    path: `/repos/${owner}/${repo}/git/refs`,
    bodyText: body,
    message: `ensureBranchExists: creating "${branch}" failed: HTTP ${res.status}: ${body}`,
  });
}

/** A run of a workflow, as the runs list answers it; the fields the run lookups match on. */
export interface WorkflowDispatchRun {
  id: number;
  created_at?: string;
  display_title?: string;
  html_url?: string;
}

/**
 * The workflow's runs started by `workflow_dispatch`, newest first, as a lookup before a dispatch reads them.
 * A 404 answers no runs: GitHub has no such workflow on the default branch, or no repository this token can see,
 * and a dispatch with the same token is refused alike. Any other failure throws, since reading it as no runs could
 * dispatch a second run (a rate limit answers 403 or 429).
 */
export async function listWorkflowDispatchRuns(token: string, owner: string, repo: string, workflowFile: string): Promise<WorkflowDispatchRun[]> {
  const res = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/actions/workflows/${workflowFile}/runs?event=workflow_dispatch&per_page=20`,
    { headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" }, signal: defaultFetchSignal() },
  );
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`workflow runs lookup answered HTTP ${res.status}`);
  return ((await res.json()) as { workflow_runs: WorkflowDispatchRun[] }).workflow_runs;
}

/**
 * Finds the workflow run ID that was triggered by a dispatch.
 *
 * GitHub's workflow_dispatch API doesn't return the run ID, so we poll the
 * runs list for a recent run on the expected branch with a "workflow_dispatch" event.
 * We filter to runs created after `dispatchedAfter` to avoid matching old runs.
 */
export const RUN_TITLE_PREFIX = "Claude AI Implementation — ";

/**
 * Finds the workflow run dispatched for a given job. Without `issueIdentifier`, the first
 * unclaimed candidate created at or after `dispatchedAfter` wins (today's behavior). With
 * `issueIdentifier`, `display_title` (the synced template's `run-name`, AII-656) disambiguates
 * concurrent dispatches on one repo: a run titled for another issue is skipped, a run titled
 * for this issue wins outright, and an old-template run with no key is kept only as a fallback
 * returned when no run matches by key.
 */
export async function findWorkflowRunId(
  token: string,
  owner: string,
  repo: string,
  workflowFile: string,
  branch: string,
  dispatchedAfter: Date,
  excludeRunIds?: Set<number>,
  issueIdentifier?: string,
): Promise<number | null> {
  const url =
    `https://api.github.com/repos/${owner}/${repo}/actions/workflows/${workflowFile}/runs` +
    `?branch=${encodeURIComponent(branch)}&event=workflow_dispatch&per_page=10`;

  const res = await fetch(url, { headers: ghHeaders(token), signal: defaultFetchSignal() });
  if (!res.ok) return null;

  const data = (await res.json()) as {
    workflow_runs: Array<{ id: number; created_at: string; display_title?: string }>;
  };

  let fallback: number | null = null;
  for (const run of data.workflow_runs) {
    if (new Date(run.created_at) < dispatchedAfter) continue;
    if (excludeRunIds && excludeRunIds.has(run.id)) continue;

    if (!issueIdentifier) return run.id;

    const title = run.display_title ?? "";
    if (title === `${RUN_TITLE_PREFIX}${issueIdentifier}`) return run.id;
    if (title.startsWith(RUN_TITLE_PREFIX)) continue; // titled for another issue
    if (fallback === null) fallback = run.id;
  }
  return fallback;
}

/**
 * Builds the `workflow_dispatch` inputs for a GHA-backed kg-refresh run, for use with
 * `postWorkflowDispatch`. The envelope's `runnerCallbackUrl` is the bare base URL (AII-548);
 * the phase and callback URL travel only in run_config. The optional top-level
 * `issue_identifier` can be stripped by the poster on a 422 from older templates.
 * `issueIdentifier` is the decoded run_config's `issue.identifier` — the
 * caller (`createKgRefreshDispatch`) decodes run_config once and
 * threads `issue.identifier` through here.
 */
export function buildKgRefreshGhaDispatchBody(opts: {
  runConfig: string;
  runToken: string;
  runProgressToken: string;
  runPublicationToken?: string;
  runnerImage: string | undefined;
  jobTimeoutMinutes?: string;
  issueIdentifier?: string;
}): DispatchInputs {
  return {
    run_config: opts.runConfig,
    run_token: opts.runToken,
    run_progress_token: opts.runProgressToken,
    ...(opts.runPublicationToken !== undefined ? { run_publication_token: opts.runPublicationToken } : {}),
    ...(opts.jobTimeoutMinutes ? { job_timeout_minutes: opts.jobTimeoutMinutes } : {}),
    ...(opts.runnerImage ? { runner_image: opts.runnerImage } : {}),
    ...(opts.issueIdentifier ? { issue_identifier: opts.issueIdentifier } : {}),
  };
}

/**
 * Private-transport KG body (AII-983): re-encodes the decoded trusted config with the result and
 * progress bearers inside `credentials` and omits them as top-level inputs. Publication
 * authority comes only from the caller's minted token. Supplied bearers are discarded;
 * only the model-auth grant and attempt token already on the config are kept.
 */
export function buildPrivateKgRefreshGhaDispatchBody(
  opts: Parameters<typeof buildKgRefreshGhaDispatchBody>[0] & { trustedConfig: RunConfigV1 },
): DispatchInputs {
  const { trustedConfig, ...rest } = opts;
  const credentials: RunCredentialsV1 = {
    ...suppliedNonBearerCredentials(trustedConfig.credentials),
    version: 1,
    resultToken: opts.runToken,
    progressToken: opts.runProgressToken,
    ...(opts.runPublicationToken ? { publicationToken: opts.runPublicationToken } : {}),
  };
  const body = buildKgRefreshGhaDispatchBody({
    ...rest,
    runConfig: encodeTrustedRunConfig({ ...trustedConfig, credentials }),
    runToken: "",
  });
  delete body.run_progress_token;
  delete body.run_publication_token;
  return body;
}

export interface WorkflowRunStatus {
  status: "queued" | "in_progress" | "completed" | string;
  conclusion: "success" | "failure" | "cancelled" | "timed_out" | string | null;
  html_url: string;
  /** ISO timestamps from the API; `updated_at` can drift past the true end time. */
  run_started_at?: string | null;
  updated_at?: string | null;
}

/**
 * Gets the current status of a workflow run.
 */
export async function getWorkflowRunStatus(
  token: string,
  owner: string,
  repo: string,
  runId: number,
): Promise<WorkflowRunStatus | null> {
  const url = `https://api.github.com/repos/${owner}/${repo}/actions/runs/${runId}`;
  const res = await fetch(url, { headers: ghHeaders(token), signal: defaultFetchSignal() });
  if (!res.ok) return null;

  const data = (await res.json()) as {
    status: string;
    conclusion: string | null;
    html_url: string;
    run_started_at?: string | null;
    updated_at?: string | null;
  };

  return {
    status: data.status,
    conclusion: data.conclusion,
    html_url: data.html_url,
    run_started_at: data.run_started_at ?? null,
    updated_at: data.updated_at ?? null,
  };
}

export interface FailedRunStepJob {
  /** The job's name, or `"unknown"` when the API omitted it. */
  jobName: string;
  htmlUrl: string | null;
}

/** The step where GitHub pulls a job's container image, so a denied or missing runner image fails there. */
export const CONTAINER_INIT_STEP = "Initialize containers";

/** The synced templates' step that mints a run's GitHub App token from the AI_IMPLEMENT_APP_ID and AI_IMPLEMENT_PRIVATE_KEY secrets. */
export const APP_TOKEN_STEP = "Generate GitHub App token";

/**
 * Finds a job of a run whose step named `stepName` failed, one of the steps above that fail before
 * the runner starts. Returns null for any other shape, a non-OK response, or a thrown error: a lookup
 * failure must never make a run less retryable.
 */
export async function getFailedRunStepJob(
  token: string,
  owner: string,
  repo: string,
  runId: number,
  stepName: string,
): Promise<FailedRunStepJob | null> {
  try {
    const url = `https://api.github.com/repos/${owner}/${repo}/actions/runs/${runId}/jobs?filter=latest&per_page=100`;
    const res = await fetch(url, { headers: ghHeaders(token), signal: defaultFetchSignal() });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      jobs?: Array<{
        name?: string;
        html_url?: string;
        steps?: Array<{ name?: string; conclusion?: string | null }>;
      }>;
    };
    for (const job of data.jobs ?? []) {
      const failed = (job.steps ?? []).some(
        (step) => step.name === stepName && step.conclusion === "failure",
      );
      if (failed) return { jobName: job.name || "unknown", htmlUrl: job.html_url || null };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Cancels a GitHub Actions workflow run.
 * Returns true on 202 (accepted) or 409 (run not in a cancellable state — benign).
 * Returns false on other non-OK HTTP statuses. Network-level errors (DNS, TCP
 * reset, timeout) propagate as a rejected promise, consistent with the other
 * helpers in this module.
 */
export async function cancelWorkflowRun(
  token: string,
  owner: string,
  repo: string,
  runId: number,
): Promise<boolean> {
  const url = `https://api.github.com/repos/${owner}/${repo}/actions/runs/${runId}/cancel`;
  const res = await fetch(url, { method: "POST", headers: ghHeaders(token), signal: defaultFetchSignal() });
  if (res.status === 202 || res.status === 409) return true;
  return false;
}

/**
 * Finds the PR URL from a workflow run's branch.
 * Looks for open PRs with a head branch matching the run.
 */
export async function findPrForRun(
  token: string,
  owner: string,
  repo: string,
  runId: number,
): Promise<string | null> {
  // First get the run to find the head branch
  const runUrl = `https://api.github.com/repos/${owner}/${repo}/actions/runs/${runId}`;
  const runRes = await fetch(runUrl, { headers: ghHeaders(token), signal: defaultFetchSignal() });
  if (!runRes.ok) return null;

  const runData = (await runRes.json()) as { head_branch: string };

  // Then look for PRs from that branch
  const prUrl = `https://api.github.com/repos/${owner}/${repo}/pulls?head=${encodeURIComponent(`${owner}:${runData.head_branch}`)}&state=open&per_page=1`;
  const prRes = await fetch(prUrl, { headers: ghHeaders(token), signal: defaultFetchSignal() });
  if (!prRes.ok) return null;

  const prs = (await prRes.json()) as Array<{ html_url: string }>;
  return prs.length > 0 ? prs[0].html_url : null;
}

/** Fresh eligibility read for the durable Claude review start owner. */
export async function getClaudeReviewPullRequest(
  token: string, owner: string, repo: string, prNumber: number,
): Promise<{ state: "open" | "closed"; headSha: string; draft: boolean; sameRepository: boolean } | null> {
  try {
    const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}`, {
      headers: ghHeaders(token), signal: defaultFetchSignal(),
    });
    if (!res.ok) return null;
    const data = await res.json() as { state?: string; draft?: boolean;
      head?: { sha?: string; repo?: { full_name?: string } | null };
      base?: { repo?: { full_name?: string } } };
    if (!data.head?.sha || !["open", "closed"].includes(data.state ?? "") ||
        typeof data.draft !== "boolean" || !data.base?.repo?.full_name) return null;
    return { state: data.state as "open" | "closed", headSha: data.head.sha, draft: data.draft,
      sameRepository: data.head.repo?.full_name === data.base.repo.full_name };
  } catch { return null; }
}

export async function getPullRequestState(
  token: string,
  owner: string,
  repo: string,
  prNumber: number,
): Promise<{ merged: boolean; state: "open" | "closed"; headRef: string | null; headSha: string | null; baseRef: string | null } | null> {
  const url = `https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}`;
  const res = await fetch(url, { headers: ghHeaders(token), signal: defaultFetchSignal() });
  if (!res.ok) return null;
  const data = (await res.json()) as { merged?: boolean; state?: string; head?: { ref?: string; sha?: string }; base?: { ref?: string } };
  return {
    merged: data.merged === true,
    state: data.state === "open" ? "open" : "closed",
    headRef: typeof data.head?.ref === "string" ? data.head.ref : null,
    headSha: typeof data.head?.sha === "string" ? data.head.sha : null,
    baseRef: typeof data.base?.ref === "string" ? data.base.ref : null,
  };
}

/**
 * Returns the GitHub-reported author type ("Bot" or "User") of a commit, or
 * `null` when the commit's author has no GitHub account (`author` is null —
 * an email-only committer) or the request fails. `ref` accepts a SHA or a
 * branch name (e.g. a PR's `headRef`). Never throws: a caller deciding
 * whether a human or the bot last wrote to a branch must treat an
 * indeterminate answer the same as "not the bot", not a fatal error.
 */
export async function getCommitAuthorType(
  token: string,
  owner: string,
  repo: string,
  ref: string,
): Promise<"Bot" | "User" | null> {
  try {
    const url = `https://api.github.com/repos/${owner}/${repo}/commits/${encodeURIComponent(ref)}`;
    const res = await fetch(url, { headers: ghHeaders(token), signal: defaultFetchSignal() });
    if (!res.ok) return null;
    const data = (await res.json()) as { author?: { type?: string } | null };
    return data.author?.type === "Bot" || data.author?.type === "User" ? data.author.type : null;
  } catch {
    return null;
  }
}

/**
 * Returns the committer date of a commit as epoch milliseconds. Unlike `getCommitAuthorType`
 * it throws on any failure (bad status, missing or invalid date, fetch error): a caller that
 * compares against it must not read an unreadable commit as "nothing to compare".
 */
export async function getCommitTime(
  token: string,
  owner: string,
  repo: string,
  ref: string,
): Promise<number> {
  const url = `https://api.github.com/repos/${owner}/${repo}/commits/${encodeURIComponent(ref)}`;
  const res = await fetch(url, { headers: ghHeaders(token), signal: defaultFetchSignal() });
  if (!res.ok) throw new Error(`getCommitTime: ${owner}/${repo}@${ref} returned ${res.status}`);
  const data = (await res.json()) as { commit?: { committer?: { date?: unknown } | null } | null };
  const date = data.commit?.committer?.date;
  const ms = typeof date === "string" ? Date.parse(date) : NaN;
  if (!Number.isFinite(ms)) throw new Error(`getCommitTime: ${owner}/${repo}@${ref} has no valid committer date`);
  return ms;
}

// ---------- Feature-branch roll-up (merge-up) helpers ----------

/**
 * Returns how many commits `head` is ahead of `base` (i.e. commits on head not yet
 * in base). 0 means head is fully merged into base — nothing to roll up. Returns null
 * if either ref is missing (404).
 */
export async function compareBranches(
  token: string,
  owner: string,
  repo: string,
  base: string,
  head: string,
): Promise<number | null> {
  // basehead path segments may contain slashes (feature/ool-78); encode each segment.
  const enc = (b: string) => b.split("/").map(encodeURIComponent).join("/");
  const url = `https://api.github.com/repos/${owner}/${repo}/compare/${enc(base)}...${enc(head)}`;
  const res = await fetch(url, { headers: ghHeaders(token), signal: defaultFetchSignal() });
  if (res.status === 404) return null;
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new GitHubApiError({
      status: res.status,
      path: `/repos/${owner}/${repo}/compare/${enc(base)}...${enc(head)}`,
      bodyText: body,
      message: `compareBranches(${base}...${head}) failed: HTTP ${res.status}: ${body}`,
    });
  }
  const data = (await res.json()) as { ahead_by?: unknown };
  return typeof data.ahead_by === "number" ? data.ahead_by : 0;
}

/** Finds an open PR for the given head→base pair; returns its number/url or null. */
export async function findOpenPullRequest(
  token: string,
  owner: string,
  repo: string,
  head: string,
  base: string,
): Promise<{ number: number; url: string } | null> {
  const url =
    `https://api.github.com/repos/${owner}/${repo}/pulls` +
    `?head=${encodeURIComponent(`${owner}:${head}`)}&base=${encodeURIComponent(base)}&state=open&per_page=1`;
  const res = await fetch(url, { headers: ghHeaders(token), signal: defaultFetchSignal() });
  if (!res.ok) return null;
  const prs = (await res.json()) as Array<{ number: number; html_url: string }>;
  return prs.length > 0 ? { number: prs[0].number, url: prs[0].html_url } : null;
}

/**
 * Finds the most relevant PR (open, closed, or merged) for the given head→base pair.
 * Selection is intent-ordered rather than list-ordered: a merged PR wins (terminal state),
 * else an open PR, else the most recently updated closed PR. This matters when several
 * PRs have existed for the same branch pair over time — GitHub's default list order is
 * `created` desc, so a newer closed PR would otherwise shadow an older PR that was later
 * reopened (reopened PRs keep their created date). The query sorts by `updated` desc so
 * the per_page=10 window holds the most recently *active* PRs (a window cut by created
 * date could drop that reopened-but-old PR entirely — something client-side sorting
 * cannot recover); the explicit selection below then makes the choice deterministic
 * without trusting response ordering.
 * Returns null on empty list or non-OK response (soft failure).
 */
export async function findPullRequestByBranches(
  token: string,
  owner: string,
  repo: string,
  head: string,
  base: string,
): Promise<{ number: number; url: string; state: "open" | "closed"; merged: boolean; headSha: string } | null> {
  const url =
    `https://api.github.com/repos/${owner}/${repo}/pulls` +
    `?head=${encodeURIComponent(`${owner}:${head}`)}&base=${encodeURIComponent(base)}` +
    `&state=all&sort=updated&direction=desc&per_page=10`;
  const res = await fetch(url, { headers: ghHeaders(token), signal: defaultFetchSignal() });
  if (!res.ok) return null;
  const prs = (await res.json()) as Array<{
    number: number;
    html_url: string;
    state: string;
    merged_at: string | null;
    updated_at: string;
    head: { sha: string };
  }>;
  if (prs.length === 0) return null;
  const pr =
    prs.find((p) => p.merged_at !== null) ??
    prs.find((p) => p.state === "open") ??
    prs.reduce((best, p) => (p.updated_at > best.updated_at ? p : best));
  return {
    number: pr.number,
    url: pr.html_url,
    state: pr.state === "open" ? "open" : "closed",
    merged: pr.merged_at !== null,
    headSha: pr.head.sha,
  };
}

/**
 * Deletes a branch ref. Treats an already-missing ref as success (idempotent —
 * branch may have been manually deleted or removed by GitHub's "delete on merge"
 * setting). The git-refs DELETE endpoint reports a missing ref as
 * 422 "Reference does not exist" (404 only covers a missing repo), so both are
 * accepted; other 422s (e.g. refusing to delete a protected branch) still throw.
 */
export async function deleteBranch(
  token: string,
  owner: string,
  repo: string,
  branch: string,
): Promise<boolean> {
  const enc = branch.split("/").map(encodeURIComponent).join("/");
  const url = `https://api.github.com/repos/${owner}/${repo}/git/refs/heads/${enc}`;
  const res = await fetch(url, { method: "DELETE", headers: ghHeaders(token), signal: defaultFetchSignal() });
  if (res.status === 204 || res.status === 404) return true;
  const body = await res.text().catch(() => "");
  if (res.status === 422 && body.includes("Reference does not exist")) return true;
  throw new GitHubApiError({
    status: res.status,
    path: `/repos/${owner}/${repo}/git/refs/heads/${enc}`,
    bodyText: body,
    message: `deleteBranch(${branch}) failed: HTTP ${res.status}: ${body}`,
  });
}

/**
 * Opens a PR head→base. Returns the created PR, or an existing open one if GitHub
 * reports a duplicate (422). Throws on other failures.
 */
export async function createPullRequest(
  token: string,
  owner: string,
  repo: string,
  opts: { head: string; base: string; title: string; body: string },
): Promise<{ number: number; url: string }> {
  const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/pulls`, {
    method: "POST",
    headers: ghHeaders(token),
    body: JSON.stringify({ head: opts.head, base: opts.base, title: opts.title, body: opts.body }),
    signal: defaultFetchSignal(),
  });
  if (res.status === 201) {
    const data = (await res.json()) as { number: number; html_url: string };
    return { number: data.number, url: data.html_url };
  }
  const body = await res.text().catch(() => "");
  // 422 with "A pull request already exists" — fetch and return the existing one.
  if (res.status === 422 && /already exists/i.test(body)) {
    const existing = await findOpenPullRequest(token, owner, repo, opts.head, opts.base);
    if (existing) return existing;
  }
  throw new GitHubApiError({
    status: res.status,
    path: `/repos/${owner}/${repo}/pulls`,
    bodyText: body,
    message: `createPullRequest(${opts.head}->${opts.base}) failed: HTTP ${res.status}: ${body}`,
  });
}

/**
 * Directly merges `head` into `base` via the Git merges API — no pull request.
 *
 * Used for internal feature-branch roll-ups: a PR's base branch name and title would
 * let Linear's GitHub integration auto-link it to the parent issue (the branch encodes
 * the identifier) and falsely mark that issue Done on merge, before its own closing work
 * runs. A plain merge commit carrying no issue identifiers / magic words avoids that.
 *
 * Returns:
 *   "merged"   — created a merge commit (201)
 *   "noop"     — nothing to merge; head already contained in base (204)
 *   "conflict" — merge conflict; needs a human (409)
 * Throws on other failures.
 */
export async function mergeBranch(
  token: string,
  owner: string,
  repo: string,
  base: string,
  head: string,
  commitMessage: string,
): Promise<"merged" | "noop" | "conflict"> {
  const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/merges`, {
    method: "POST",
    headers: ghHeaders(token),
    body: JSON.stringify({ base, head, commit_message: commitMessage }),
    signal: defaultFetchSignal(),
  });
  if (res.status === 201) return "merged";
  if (res.status === 204) return "noop"; // already up to date
  if (res.status === 409) return "conflict";
  const body = await res.text().catch(() => "");
  throw new GitHubApiError({
    status: res.status,
    path: `/repos/${owner}/${repo}/merges`,
    bodyText: body,
    message: `mergeBranch(${head} -> ${base}) failed: HTTP ${res.status}: ${body}`,
  });
}

// ---------- Auto-merge (child PR -> grouping branch) helpers ----------

export async function listOpenPullRequests(
  token: string, owner: string, repo: string,
): Promise<Array<{ number: number; url: string; base: string; head: string; headSha: string; draft: boolean; title: string }>> {
  const url = `https://api.github.com/repos/${owner}/${repo}/pulls?state=open&per_page=100`;
  const res = await fetch(url, { headers: ghHeaders(token), signal: defaultFetchSignal() });
  if (!res.ok) return [];
  const prs = (await res.json()) as Array<{
    number: number; html_url: string; draft?: boolean; title: string;
    base: { ref: string }; head: { ref: string; sha: string };
  }>;
  return prs.map((p) => ({
    number: p.number, url: p.html_url, base: p.base.ref,
    head: p.head.ref, headSha: p.head.sha, draft: p.draft === true, title: p.title,
  }));
}

export interface OpenPullRequest {
  author: string | null;
  number: number;
  url: string;
  base: string;
  head: string;
  headSha: string;
  draft: boolean;
  title: string;
  createdAt: number; // Epoch milliseconds from GitHub's created_at.
}

/** Lists every open PR, rejecting incomplete reads (including the 50-page limit). */
export async function listAllOpenPullRequests(
  token: string, owner: string, repo: string,
): Promise<OpenPullRequest[]> {
  let url: string | null = `https://api.github.com/repos/${owner}/${repo}/pulls?state=open&per_page=100`;
  const pulls: OpenPullRequest[] = [];
  for (let page = 0; page < 50; page++) {
    const res = await fetch(url, { headers: ghHeaders(token), signal: defaultFetchSignal() });
    if (!res.ok) {
      throw new Error(`Cannot list open pull requests for ${owner}/${repo}: HTTP ${res.status}`);
    }
    const data = (await res.json()) as Array<{
      number: number; html_url: string; draft?: boolean; title: string; created_at: string;
      user?: { login?: string | null } | null;
      base: { ref: string }; head: { ref: string; sha: string };
    }>;
    for (const p of data) {
      const createdAt = Date.parse(p.created_at);
      if (Number.isNaN(createdAt)) {
        throw new Error(`Invalid created_at for ${owner}/${repo} pull request #${p.number}`);
      }
      pulls.push({
        number: p.number, url: p.html_url, base: p.base.ref,
        head: p.head.ref, headSha: p.head.sha, draft: p.draft === true,
        title: p.title, createdAt, author: p.user?.login ?? null,
      });
    }
    url = parseLinkNext(res.headers.get("link"));
    if (!url) return pulls;
  }
  throw new Error(`Cannot list all open pull requests for ${owner}/${repo}: exceeded 50 pages`);
}

/** Repos for which a check-runs permission denial has already been logged this process —
 *  auto-merge polls every open PR on every tick, and a missing Checks: read grant does not
 *  clear itself between polls, so an unconditional warn would repeat once per PR per tick. */
const checksPermissionDeniedLogged = new Set<string>();
export function resetChecksPermissionDeniedLogging(): void { checksPermissionDeniedLogged.clear(); }

export async function getCombinedChecksState(
  token: string, owner: string, repo: string, sha: string,
): Promise<"success" | "pending" | "failure"> {
  const runsRes = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/commits/${sha}/check-runs?per_page=100`,
    { headers: ghHeaders(token), signal: defaultFetchSignal() });
  const statusRes = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/commits/${sha}/status`,
    { headers: ghHeaders(token), signal: defaultFetchSignal() });
  const FAIL = new Set(["failure", "timed_out", "cancelled", "action_required", "stale"]);
  if (runsRes.ok) {
    const data = (await runsRes.json()) as { check_runs?: Array<{ status: string; conclusion: string | null }> };
    for (const c of data.check_runs ?? []) {
      if (c.status !== "completed") return "pending";
      if (c.conclusion && FAIL.has(c.conclusion)) return "failure";
    }
  } else {
    // A check-runs read we could not do is not evidence the checks passed — falling through to
    // the unconditional "success" below would let auto-merge merge a PR with red or running
    // checks purely because the token could not read them (AII-736). "pending" holds the PR
    // the same way an in-progress check would, via the existing auto-merge.ts:84 branch. This
    // applies to every unreadable response, not only a permission denial: a transient 5xx is
    // just as much "not evidence the checks passed" as a 403, and this call has no retry loop
    // of its own to fall back on before auto-merge acts on its result.
    const repoKey = `${owner}/${repo}`;
    if (!checksPermissionDeniedLogged.has(repoKey)) {
      checksPermissionDeniedLogged.add(repoKey);
      console.warn(
        isChecksPermissionError({ status: runsRes.status })
          ? `[github] Cannot read check runs for ${repoKey}: the GitHub App lacks Checks: read, or the installation hasn't accepted updated permissions. Holding PRs on this repo as pending until it's granted.`
          : `[github] Cannot read check runs for ${repoKey}: HTTP ${runsRes.status}. Holding PRs on this repo as pending until the read succeeds.`,
      );
    }
    return "pending";
  }
  if (statusRes.ok) {
    const s = (await statusRes.json()) as { state?: string; total_count?: number };
    if (s.state === "failure" || s.state === "error") return "failure";
    if (s.state === "pending" && (s.total_count ?? 0) > 0) return "pending";
  }
  return "success";
}

/** The check runs of `sha`. Throws on an unreadable response, so a caller never reads "no checks" from a failed read. */
export async function listCheckRuns(
  token: string, owner: string, repo: string, sha: string,
): Promise<Array<{ name: string; appSlug: string; status: string; conclusion: string | null }>> {
  const res = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/commits/${sha}/check-runs?per_page=100`,
    { headers: ghHeaders(token), signal: defaultFetchSignal() });
  if (!res.ok) throw new Error(`check-runs read failed: HTTP ${res.status}`);
  const data = (await res.json()) as { check_runs?: Array<{ name: string; status: string; conclusion: string | null; app?: { slug?: string } | null }> };
  return (data.check_runs ?? []).map((c) => ({ name: c.name, appSlug: c.app?.slug ?? "", status: c.status, conclusion: c.conclusion }));
}

export async function hasChangesRequestedReview(
  token: string, owner: string, repo: string, prNumber: number,
): Promise<boolean> {
  const res = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}/reviews?per_page=100`,
    { headers: ghHeaders(token), signal: defaultFetchSignal() });
  if (!res.ok) return false;
  const reviews = (await res.json()) as Array<{ user: { id: number } | null; state: string }>;
  const latest = new Map<number, string>();
  for (const r of reviews) {
    if (!r.user || r.state === "COMMENTED") continue;
    latest.set(r.user.id, r.state);
  }
  return [...latest.values()].includes("CHANGES_REQUESTED");
}

export type PrReadinessReason =
  | "clean" | "closed" | "draft" | "head_moved" | "dirty" | "behind" | "blocked" | "unstable"
  | "unknown" | "unrecognized" | "changes_requested" | "error";

export interface PrReadiness {
  ready: boolean;
  reason: PrReadinessReason;
  headSha: string | null;
  mergeableState: string | null;
}

/** The fields of a `GET /pulls/{n}` response that readiness reads. */
export interface PullReadinessFields {
  state?: string;
  draft?: boolean;
  merged?: boolean;
  mergeable?: boolean | null;
  mergeable_state?: string;
  head?: { sha?: string };
}

/**
 * The one rule for "GitHub reports this PR clean to merge at this head": open, not a draft,
 * head equal to `expectedHeadSha` when given, `mergeable === true` and `mergeable_state === "clean"`.
 * Pure; reviews are not read here. Shared by child auto-merge (via `getPrReadiness`) and the
 * review-fix merge policy (`src/review-fix-github-adapter.ts`).
 */
export function classifyPullReadiness(pr: PullReadinessFields, expectedHeadSha?: string): PrReadiness {
  const headSha = pr.head?.sha ?? null;
  const mergeableState = pr.mergeable_state ?? null;
  const result = (ready: boolean, reason: PrReadinessReason): PrReadiness => ({ ready, reason, headSha, mergeableState });
  if (pr.state !== "open" || pr.merged) return result(false, "closed");
  if (pr.draft) return result(false, "draft");
  if (expectedHeadSha && headSha !== expectedHeadSha) return result(false, "head_moved");
  if (pr.mergeable === null || pr.mergeable === undefined || mergeableState === "unknown") return result(false, "unknown");
  if (mergeableState !== "clean" || pr.mergeable !== true) {
    const known: PrReadinessReason[] = ["dirty", "behind", "blocked", "unstable"];
    return result(false, known.find((k) => k === mergeableState) ?? "unrecognized");
  }
  return result(true, "clean");
}

export interface PrReadinessOpts {
  sleep?: (ms: number) => Promise<void>;
  retries?: number;
  intervalMs?: number;
}

/**
 * Whether GitHub reports the PR clean to merge at `expectedHeadSha` (see `classifyPullReadiness`),
 * with no reviewer's latest review `CHANGES_REQUESTED`. `mergeable` is computed lazily, so an
 * unknown state is re-read a few times before giving up (the caller's next tick tries again).
 * Never throws; a failed read is `reason: "error"`.
 */
export async function getPrReadiness(
  token: string, owner: string, repo: string, prNumber: number,
  expectedHeadSha?: string, opts: PrReadinessOpts = {},
): Promise<PrReadiness> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const retries = opts.retries ?? 3;
  const intervalMs = opts.intervalMs ?? 2000;
  const failed: PrReadiness = { ready: false, reason: "error", headSha: null, mergeableState: null };
  try {
    let verdict: PrReadiness = failed;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}`,
        { headers: ghHeaders(token), signal: defaultFetchSignal() });
      if (!res.ok) return failed;
      verdict = classifyPullReadiness((await res.json()) as PullReadinessFields, expectedHeadSha);
      if (verdict.reason !== "unknown") break;
      if (attempt < retries) await sleep(intervalMs);
    }
    if (!verdict.ready) return verdict;
    if (await hasChangesRequestedReview(token, owner, repo, prNumber)) return { ...verdict, ready: false, reason: "changes_requested" };
    return verdict;
  } catch {
    return failed;
  }
}

export async function mergePullRequest(
  token: string, owner: string, repo: string, prNumber: number, sha: string,
  method: "merge" | "squash" | "rebase",
): Promise<"merged" | "blocked" | "conflict"> {
  const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}/merge`, {
    method: "PUT", headers: ghHeaders(token),
    body: JSON.stringify({ merge_method: method, sha }),
    signal: defaultFetchSignal(),
  });
  if (res.status === 200) return "merged";
  if (res.status === 405) return "blocked";
  if (res.status === 409) return "conflict";
  const body = await res.text().catch(() => "");
  throw new GitHubApiError({
    status: res.status, path: `/repos/${owner}/${repo}/pulls/${prNumber}/merge`,
    bodyText: body, message: `mergePullRequest(#${prNumber}) failed: HTTP ${res.status}: ${body}`,
  });
}

/**
 * Closes an open PR without merging (state: "closed"). Used to close a kg-refresh
 * snapshot PR whose callback reported failure, leaving a record of what was attempted.
 */
export async function closePullRequest(
  token: string, owner: string, repo: string, prNumber: number,
): Promise<void> {
  const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}`, {
    method: "PATCH", headers: ghHeaders(token),
    body: JSON.stringify({ state: "closed" }),
    signal: defaultFetchSignal(),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new GitHubApiError({
      status: res.status, path: `/repos/${owner}/${repo}/pulls/${prNumber}`,
      bodyText: body, message: `closePullRequest(#${prNumber}) failed: HTTP ${res.status}: ${body}`,
    });
  }
}

export async function addCommentReaction(
  token: string,
  owner: string,
  repo: string,
  commentId: number,
  content: string,
): Promise<void> {
  const res = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/issues/comments/${commentId}/reactions`,
    {
      method: "POST",
      headers: { ...ghHeaders(token), "Content-Type": "application/json" },
      body: JSON.stringify({ content }),
      signal: defaultFetchSignal(),
    },
  );
  // Adding a reaction that already exists returns 200 (idempotent); 201 = created.
  // A 422 here is a real Validation Failed (not "already exists" — that's 200), so
  // surface it rather than masking it as success. The caller invokes this as a
  // best-effort ack (fire-and-forget with .catch), so a throw is logged, not fatal,
  // and never loses the already-enqueued row.
  if (res.status === 201 || res.status === 200) return;
  const body = await res.text().catch(() => "");
  throw new GitHubApiError({
    status: res.status,
    path: `/repos/${owner}/${repo}/issues/comments/${commentId}/reactions`,
    bodyText: body,
    message: `addCommentReaction(${commentId}, ${content}) failed: HTTP ${res.status}: ${body}`,
  });
}

/** Lists up to 100 branch names for a repo. Returns [] on error. */
export async function listBranchNames(token: string, owner: string, repo: string): Promise<string[]> {
  const url = `https://api.github.com/repos/${owner}/${repo}/branches?per_page=100`;
  const res = await fetch(url, { headers: ghHeaders(token), signal: defaultFetchSignal() });
  if (!res.ok) return [];
  const data = (await res.json()) as Array<{ name?: unknown }>;
  return data.flatMap((b) => (typeof b.name === "string" ? [b.name] : []));
}

/** Lists up to 100 tag names for a repo. Returns [] on error. */
export async function listTagNames(token: string, owner: string, repo: string): Promise<string[]> {
  const url = `https://api.github.com/repos/${owner}/${repo}/tags?per_page=100`;
  const res = await fetch(url, { headers: ghHeaders(token), signal: defaultFetchSignal() });
  if (!res.ok) return [];
  const data = (await res.json()) as Array<{ name?: unknown }>;
  return data.flatMap((t) => (typeof t.name === "string" ? [t.name] : []));
}

/** Extracts the next-page URL from a GitHub Link response header, or null if none. */
export function parseLinkNext(header: string | null): string | null {
  if (!header) return null;
  for (const part of header.split(",")) {
    const match = part.match(/<([^>]+)>;\s*rel="next"/);
    if (match) return match[1];
  }
  return null;
}

/** Lists branches and tags for a repo, throwing GitHubApiError on any non-200 response. */
export async function listRepoBranchesAndTags(
  token: string | null,
  owner: string,
  repo: string,
): Promise<{ branches: string[]; tags: string[] }> {
  async function fetchAllNames(initialUrl: string, path: string): Promise<string[]> {
    const names: string[] = [];
    let url: string | null = initialUrl;
    while (url) {
      const res = await fetch(url, { headers: srcHeaders(token), signal: defaultFetchSignal() });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new GitHubApiError({ status: res.status, path, bodyText: body });
      }
      const data = (await res.json()) as Array<{ name?: unknown }>;
      names.push(...data.flatMap((item) => (typeof item.name === "string" ? [item.name] : [])));
      url = parseLinkNext(res.headers.get("link"));
    }
    return names;
  }

  const [branches, tags] = await Promise.all([
    fetchAllNames(`https://api.github.com/repos/${owner}/${repo}/branches?per_page=100`, `/repos/${owner}/${repo}/branches`),
    fetchAllNames(`https://api.github.com/repos/${owner}/${repo}/tags?per_page=100`, `/repos/${owner}/${repo}/tags`),
  ]);
  return { branches, tags };
}

/** How far a paged read may go: its page cap, and the installation budget floor it must leave behind. */
export interface GitHubReadBudget {
  /** The most pages one read requests. */
  maxPages: number;
  /** Stop before the next page when x-ratelimit-remaining falls below this share of x-ratelimit-limit (0 to 1). */
  minRemainingShare: number;
}

/** What one GitHub response's rate-limit headers say, as the caller plans its next request. */
export interface GitHubRateLimitSeen {
  remaining: number;
  limit: number;
  /** x-ratelimit-reset, in epoch milliseconds. */
  resetAt: number;
}

/** Why a paged read stopped before its last page. */
export type PagedReadStop = "complete" | "page-cap" | "budget" | "rate-limited";

export interface PagedRead<T> {
  items: T[];
  stop: PagedReadStop;
  /** From the last response's headers; null when GitHub sent none. */
  rateLimit: GitHubRateLimitSeen | null;
  /** When stop is "rate-limited": the time a read may start again, in epoch milliseconds. */
  rateLimitedUntil?: number;
}

export interface ConditionalRead<T> {
  /** Null when GitHub answers 404 (no such branch, or no Release), and on a 304. */
  value: T | null;
  /** True when GitHub answered 304 to the ETag sent: nothing changed, and the caller keeps its last value. */
  notModified: boolean;
  /** The ETag to send next time; null when GitHub sent none. */
  etag: string | null;
  rateLimit: GitHubRateLimitSeen | null;
  /** When GitHub refused the read for its rate limit: the time a read may start again, in epoch milliseconds. */
  rateLimitedUntil?: number;
}

export interface CompareCommit { sha: string; message: string; authorLogin: string | null; committedAt: string }

export interface MergedPullRequest { number: number; title: string; mergeCommitSha: string; mergedAt: string; authorLogin: string | null; labels: string[] }

export interface TagRef { name: string; commitSha: string }

export interface LatestRelease { tagName: string; createdAt: string }

/** Reads x-ratelimit-remaining, -limit and -reset, converting the reset from epoch seconds; null when any is absent. */
function readGitHubRateLimit(res: Response): GitHubRateLimitSeen | null {
  const remainingHeader = res.headers.get("x-ratelimit-remaining");
  const limitHeader = res.headers.get("x-ratelimit-limit");
  const resetHeader = res.headers.get("x-ratelimit-reset");
  if (remainingHeader === null || limitHeader === null || resetHeader === null) return null;
  const remaining = Number(remainingHeader);
  const limit = Number(limitHeader);
  const reset = Number(resetHeader);
  if (!Number.isFinite(remaining) || !Number.isFinite(limit) || !Number.isFinite(reset)) return null;
  return { remaining, limit, resetAt: reset * 1000 };
}

/** Whether the response leaves the installation below the caller's floor. Absent or unparseable headers never do. */
function belowReadBudgetFloor(res: Response, minRemainingShare: number): boolean {
  const remainingHeader = res.headers.get("x-ratelimit-remaining");
  const limitHeader = res.headers.get("x-ratelimit-limit");
  if (remainingHeader === null || limitHeader === null) return false;
  const remaining = Number(remainingHeader);
  const limit = Number(limitHeader);
  if (!Number.isFinite(remaining) || !Number.isFinite(limit)) return false;
  return remaining < minRemainingShare * limit;
}

interface PageOutcome<T> {
  items: T[];
  /** True when this page proves no later page can add anything, as the pull-request cutoff does. */
  done?: boolean;
}

/**
 * Reads a GitHub list one page at a time, following `Link` rel="next".
 * Stops complete, at the caller's page cap, below its budget floor, or at a rate-limit refusal,
 * keeping the items read so far. Any other non-2xx response throws `GitHubApiError`.
 */
async function pagedGitHubRead<T>(
  token: string,
  initialUrl: string,
  path: string,
  budget: GitHubReadBudget,
  parsePage: (body: unknown) => PageOutcome<T>,
): Promise<PagedRead<T>> {
  const items: T[] = [];
  let url: string | null = initialUrl;
  let pages = 0;
  let rateLimit: GitHubRateLimitSeen | null = null;

  // A cap below one page stops the read before its first request. Nothing established that the
  // repository has no more results, so the answer is a page cap, never a complete read.
  if (!(budget.maxPages >= 1)) return { items, stop: "page-cap", rateLimit };

  while (url !== null && pages < budget.maxPages) {
    const res = await fetch(url, { headers: srcHeaders(token), signal: defaultFetchSignal() });
    const limitedUntil = gitHubRateLimitedUntil(res);
    if (limitedUntil !== null) {
      return { items, stop: "rate-limited", rateLimit: readGitHubRateLimit(res), rateLimitedUntil: limitedUntil };
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new GitHubApiError({ status: res.status, path, bodyText: body });
    }
    pages += 1;
    rateLimit = readGitHubRateLimit(res);
    const outcome = parsePage(await res.json());
    items.push(...outcome.items);

    const next = parseLinkNext(res.headers.get("link"));
    // No next page, or a page that proves no later one can add anything, is complete even at the cap.
    if (next === null || outcome.done === true) return { items, stop: "complete", rateLimit };
    if (pages >= budget.maxPages) return { items, stop: "page-cap", rateLimit };
    if (belowReadBudgetFloor(res, budget.minRemainingShare)) return { items, stop: "budget", rateLimit };
    url = next;
  }
  return { items, stop: "complete", rateLimit };
}

/** Reads one conditional GitHub resource, sending `If-None-Match` only when given an ETag. */
async function conditionalGitHubRead<T>(
  token: string,
  url: string,
  path: string,
  etag: string | null,
  parseValue: (body: unknown) => T,
): Promise<ConditionalRead<T>> {
  const headers = srcHeaders(token);
  if (etag !== null) headers["If-None-Match"] = etag;
  const res = await fetch(url, { headers, signal: defaultFetchSignal() });
  const rateLimit = readGitHubRateLimit(res);
  const responseEtag = res.headers.get("etag");

  const limitedUntil = gitHubRateLimitedUntil(res);
  if (limitedUntil !== null) {
    return { value: null, notModified: false, etag: responseEtag, rateLimit, rateLimitedUntil: limitedUntil };
  }
  if (res.status === 304) {
    // A 304 answers a conditional request; one to a read that sent no ETag is not an answer.
    if (etag === null) throw new GitHubApiError({ status: 304, path, bodyText: "" });
    return { value: null, notModified: true, etag: responseEtag, rateLimit };
  }
  if (res.status === 404) return { value: null, notModified: false, etag: responseEtag, rateLimit };
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new GitHubApiError({ status: res.status, path, bodyText: body });
  }
  return { value: parseValue(await res.json()), notModified: false, etag: responseEtag, rateLimit };
}

function parseComparePage(body: unknown): PageOutcome<CompareCommit> & { totalCommits: number | null } {
  if (body === null || typeof body !== "object") throw new Error("listCommitsBetween: GitHub answered without a compare body");
  const data = body as { total_commits?: unknown; commits?: unknown };
  if (!Array.isArray(data.commits)) throw new Error("listCommitsBetween: GitHub answered without a commits array");
  const items = data.commits.flatMap((raw): CompareCommit[] => {
    if (raw === null || typeof raw !== "object") return [];
    const commit = raw as {
      sha?: unknown;
      commit?: { message?: unknown; committer?: { date?: unknown } | null } | null;
      author?: { login?: unknown } | null;
    };
    const { sha } = commit;
    const message = commit.commit?.message;
    const committedAt = commit.commit?.committer?.date;
    if (typeof sha !== "string" || typeof message !== "string" || typeof committedAt !== "string") return [];
    const authorLogin = typeof commit.author?.login === "string" ? commit.author.login : null;
    return [{ sha, message, authorLogin, committedAt }];
  });
  return { items, totalCommits: typeof data.total_commits === "number" ? data.total_commits : null };
}

/**
 * Reads the commits between two refs, oldest first as GitHub orders them.
 * The compare endpoint caps a reply at 250 commits without a paging parameter, so every request sends `per_page=100`.
 */
export async function listCommitsBetween(
  token: string,
  owner: string,
  repo: string,
  base: string,
  head: string,
  budget: GitHubReadBudget,
): Promise<PagedRead<CompareCommit> & { totalCommits: number | null }> {
  const enc = (ref: string) => ref.split("/").map(encodeURIComponent).join("/");
  const url = `https://api.github.com/repos/${owner}/${repo}/compare/${enc(base)}...${enc(head)}?per_page=100`;
  let totalCommits: number | null = null;
  const result = await pagedGitHubRead(token, url, `/repos/${owner}/${repo}/compare/${enc(base)}...${enc(head)}`, budget, (body) => {
    const page = parseComparePage(body);
    if (page.totalCommits !== null) totalCommits = page.totalCommits;
    return { items: page.items };
  });
  return { ...result, totalCommits };
}

function parsePullsPage(body: unknown, mergedAfter: string | null): PageOutcome<MergedPullRequest> {
  if (!Array.isArray(body)) throw new Error("listMergedPullRequests: GitHub answered without a pull request array");
  const mergedAfterMs = mergedAfter === null ? null : Date.parse(mergedAfter);

  // A pull request merged after `mergedAfter` was also updated after it, so a page whose last
  // (raw) pull request was updated strictly before the cutoff proves no later page holds a merge.
  const last = body[body.length - 1];
  const lastUpdatedAt = last !== null && typeof last === "object" && typeof (last as { updated_at?: unknown }).updated_at === "string"
    ? (last as { updated_at: string }).updated_at
    : null;
  const done = mergedAfterMs !== null && lastUpdatedAt !== null && Date.parse(lastUpdatedAt) < mergedAfterMs;

  const items = body.flatMap((raw): MergedPullRequest[] => {
    if (raw === null || typeof raw !== "object") return [];
    const pr = raw as {
      number?: unknown;
      title?: unknown;
      merge_commit_sha?: unknown;
      merged_at?: unknown;
      user?: { login?: unknown } | null;
      labels?: unknown;
    };
    const { number, title, merge_commit_sha: mergeCommitSha, merged_at: mergedAt } = pr;
    if (typeof number !== "number" || typeof title !== "string") return [];
    if (typeof mergeCommitSha !== "string" || typeof mergedAt !== "string") return [];
    if (mergedAfterMs !== null && !(Date.parse(mergedAt) > mergedAfterMs)) return [];
    const labels = Array.isArray(pr.labels)
      ? pr.labels.flatMap((label) => (label !== null && typeof label === "object" && typeof (label as { name?: unknown }).name === "string" ? [(label as { name: string }).name] : []))
      : [];
    const authorLogin = typeof pr.user?.login === "string" ? pr.user.login : null;
    return [{ number, title, mergeCommitSha, mergedAt, authorLogin, labels }];
  });
  return { items, done };
}

/** Reads the pull requests merged into `baseBranch`, newest-updated first, keeping only merges after `mergedAfter` when given. */
export async function listMergedPullRequests(
  token: string,
  owner: string,
  repo: string,
  baseBranch: string,
  mergedAfter: string | null,
  budget: GitHubReadBudget,
): Promise<PagedRead<MergedPullRequest>> {
  const url = `https://api.github.com/repos/${owner}/${repo}/pulls?state=closed&base=${encodeURIComponent(baseBranch)}&sort=updated&direction=desc&per_page=100`;
  return pagedGitHubRead(token, url, `/repos/${owner}/${repo}/pulls`, budget, (body) => parsePullsPage(body, mergedAfter));
}

function parseTagsPage(body: unknown): PageOutcome<TagRef> {
  if (!Array.isArray(body)) throw new Error("listTags: GitHub answered without a tag array");
  const items = body.flatMap((raw): TagRef[] => {
    if (raw === null || typeof raw !== "object") return [];
    const tag = raw as { name?: unknown; commit?: { sha?: unknown } | null };
    if (typeof tag.name !== "string" || typeof tag.commit?.sha !== "string") return [];
    return [{ name: tag.name, commitSha: tag.commit.sha }];
  });
  return { items };
}

/**
 * Reads every tag page, keeping GitHub's order, which its docs do not define:
 * a caller that needs the newest tag reads them all.
 */
export async function listTags(
  token: string,
  owner: string,
  repo: string,
  budget: GitHubReadBudget,
): Promise<PagedRead<TagRef>> {
  return pagedGitHubRead(token, `https://api.github.com/repos/${owner}/${repo}/tags?per_page=100`, `/repos/${owner}/${repo}/tags`, budget, parseTagsPage);
}

/**
 * Reads the repository's most recent non-prerelease, non-draft Release, sending the caller's ETag when it has one.
 * A Release's `target_commitish` may be a branch name, so a caller finds its commit through the Release's tag.
 */
export async function getLatestRelease(
  token: string,
  owner: string,
  repo: string,
  etag: string | null,
): Promise<ConditionalRead<LatestRelease>> {
  return conditionalGitHubRead(
    token,
    `https://api.github.com/repos/${owner}/${repo}/releases/latest`,
    `/repos/${owner}/${repo}/releases/latest`,
    etag,
    (body) => {
      if (body === null || typeof body !== "object") throw new Error("getLatestRelease: GitHub answered without a release body");
      const release = body as { tag_name?: unknown; created_at?: unknown };
      if (typeof release.tag_name !== "string" || typeof release.created_at !== "string") {
        throw new Error("getLatestRelease: GitHub answered without tag_name and created_at");
      }
      return { tagName: release.tag_name, createdAt: release.created_at };
    },
  );
}

/** Reads a branch's head commit, sending the caller's ETag when it has one. */
export async function getBranchHead(
  token: string,
  owner: string,
  repo: string,
  branch: string,
  etag: string | null,
): Promise<ConditionalRead<string>> {
  return conditionalGitHubRead(
    token,
    `https://api.github.com/repos/${owner}/${repo}/commits?sha=${encodeURIComponent(branch)}&per_page=1`,
    `/repos/${owner}/${repo}/commits`,
    etag,
    (body) => {
      if (!Array.isArray(body)) throw new Error("getBranchHead: GitHub answered without a commit list");
      const first = body[0] as { sha?: unknown } | undefined;
      if (typeof first?.sha !== "string") throw new Error("getBranchHead: GitHub answered without a commit sha");
      return first.sha;
    },
  );
}

/**
 * Returns the default branch for a repository, or null if the request fails.
 */
export async function getRepoDefaultBranch(
  token: string | null,
  owner: string,
  repo: string,
): Promise<string | null> {
  const res = await fetch(`https://api.github.com/repos/${owner}/${repo}`, { headers: srcHeaders(token), signal: defaultFetchSignal() });
  if (!res.ok) return null;
  const data = (await res.json()) as { default_branch?: unknown };
  return typeof data.default_branch === "string" ? data.default_branch : null;
}

/**
 * Resolves a branch name, tag name, or commit SHA to its commit SHA.
 * Returns null when the ref does not exist or the lookup fails.
 * Uses the commits list endpoint, which accepts branches, tags, and SHAs as `sha`.
 */
export async function getRefSha(token: string | null, owner: string, repo: string, ref: string): Promise<string | null> {
  const url =
    `https://api.github.com/repos/${owner}/${repo}/commits?sha=${encodeURIComponent(ref)}&per_page=1`;
  const res = await fetch(url, { headers: srcHeaders(token), signal: defaultFetchSignal() });
  // 404 = repo not found, 422 = invalid ref
  if (!res.ok) return null;
  const data = (await res.json()) as Array<{ sha?: unknown }>;
  const sha = data[0]?.sha;
  return typeof sha === "string" ? sha : null;
}

/**
 * Returns how many commits `head` is behind `base`. Null on 404 or other failure.
 * Uses the GitHub compare API: `behind_by > 0` means head is missing commits from base.
 */
export async function compareCommits(
  token: string | null,
  owner: string,
  repo: string,
  base: string,
  head: string,
): Promise<{ behindBy: number } | null> {
  const url = `https://api.github.com/repos/${owner}/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`;
  const res = await fetch(url, { headers: srcHeaders(token), signal: defaultFetchSignal() });
  if (!res.ok) return null;
  const data = (await res.json()) as { behind_by?: unknown };
  return { behindBy: typeof data.behind_by === "number" ? data.behind_by : 0 };
}

/**
 * A file's text from `ref` when given, else from the repository's GitHub default branch (no `ref` sent), or
 * `null` when it does not exist.
 * Any other failure throws, so a caller inside a retried step never reads "no file" from an outage.
 */
export async function getDefaultBranchFileText(token: string, owner: string, repo: string, path: string, ref?: string): Promise<string | null> {
  const query = ref ? `?ref=${encodeURIComponent(ref)}` : "";
  const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}${query}`, { headers: ghHeaders(token), signal: defaultFetchSignal() });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`getDefaultBranchFileText ${path} failed: HTTP ${res.status}`);
  const body = (await res.json()) as { content?: string; encoding?: string; type?: string };
  if (body.type !== "file" || body.encoding !== "base64" || typeof body.content !== "string") return null;
  return Buffer.from(body.content, "base64").toString("utf8");
}

/** What an unauthenticated read sees of a repository. */
export interface PublicRepositoryRead {
  /** The HTTP status of `GET /repos/{owner}/{repo}`: 200 for a public repository, 404 for a private or missing one. */
  status: number;
  /** Whether the requested ref resolves, or null when no ref was asked or the repository read failed. */
  refExists: boolean | null;
  /** When GitHub refused a read for its rate limit, the time it may be read again, in epoch milliseconds. */
  rateLimitedUntil?: number;
}

/**
 * When a refused response may be retried, by GitHub's rate-limit rules, or null when GitHub did not refuse it for a rate limit:
 * `retry-after` seconds from now, else the primary limit's `x-ratelimit-reset` (UTC epoch seconds), else a minute.
 */
export function gitHubRateLimitedUntil(res: Response, now: number = Date.now()): number | null {
  if (res.status !== 403 && res.status !== 429) return null;
  const retryAfter = res.headers.get("retry-after");
  if (retryAfter !== null && /^\d+$/.test(retryAfter)) return now + Number(retryAfter) * 1000;
  if (res.headers.get("x-ratelimit-remaining") !== "0") return null;
  const reset = Number(res.headers.get("x-ratelimit-reset"));
  return reset > 0 ? reset * 1000 : now + 60_000;
}

/**
 * Reads a repository without a token, as a run clones one on an owner the App is not installed on.
 * GitHub limits unauthenticated reads to 60 an hour per IP, so a caller makes these only for such owners.
 */
export async function readPublicRepository(owner: string, repo: string, ref?: string): Promise<PublicRepositoryRead> {
  const base = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const res = await fetch(base, { headers: srcHeaders(null), signal: defaultFetchSignal() });
  const limited = gitHubRateLimitedUntil(res);
  if (limited !== null) return { status: res.status, refExists: null, rateLimitedUntil: limited };
  if (!res.ok || ref === undefined) return { status: res.status, refExists: null };
  const commit = await fetch(`${base}/commits?sha=${encodeURIComponent(ref)}&per_page=1`, { headers: srcHeaders(null), signal: defaultFetchSignal() });
  // getRefSha's reading: 404 is a missing repository and 422 an invalid ref. Anything else is not an answer about the ref.
  if (commit.status === 404 || commit.status === 422) return { status: res.status, refExists: false };
  const commitLimited = gitHubRateLimitedUntil(commit);
  if (commitLimited !== null) return { status: res.status, refExists: null, rateLimitedUntil: commitLimited };
  if (!commit.ok) throw new GitHubApiError({ status: commit.status, path: `/repos/${owner}/${repo}/commits`, bodyText: await commit.text() });
  return { status: res.status, refExists: true };
}

/** One repository's reads for `readRepositoryFacts`. */
export interface RepositoryFactsRequest {
  repo: string;
  /** Git revision expressions, as `git rev-parse` reads them: `HEAD:<path>` for a file on the default branch, `<ref>:<path>`, or a bare `<ref>`. */
  expressions: string[];
  /** Head branch names whose open pull request to look up. */
  openPullRequestHeads: string[];
}

/** What a token sees of one repository. */
export interface RepositoryFacts {
  /** False when the token cannot see the repository or it does not exist, which GitHub answers alike. */
  visible: boolean;
  /** Whether a visible repository is private; false when it is not visible. */
  private: boolean;
  defaultBranch: string | null;
  /** Whether each requested expression names an existing Git object. */
  exists: Record<string, boolean>;
  /** The newest open pull request from each requested head branch, as workflow sync picks its own, or null. */
  openPullRequests: Record<string, { number: number; url: string } | null>;
}

/**
 * Reads every requested repository of one owner in a single GraphQL query.
 * Values travel as variables, never inside the query text. Throws on a failed request or any error other than an unseen repository.
 */
export async function readRepositoryFacts(token: string, owner: string, requests: RepositoryFactsRequest[]): Promise<Map<string, RepositoryFacts>> {
  const variables: Record<string, string> = { owner };
  const declarations = ["$owner: String!"];
  const declare = (name: string, value: string) => {
    variables[name] = value;
    declarations.push(`$${name}: String!`);
    return `$${name}`;
  };
  const selections = requests.map((request, r) => {
    const objects = request.expressions.map((expression, e) => `e${e}: object(expression: ${declare(`r${r}e${e}`, expression)}) { __typename }`);
    const pulls = request.openPullRequestHeads.map((head, p) =>
      `p${p}: pullRequests(states: OPEN, headRefName: ${declare(`r${r}p${p}`, head)}, first: 1, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { number url } }`);
    return `r${r}: repository(owner: $owner, name: ${declare(`r${r}`, request.repo)}) { isPrivate defaultBranchRef { name } ${[...objects, ...pulls].join(" ")} }`;
  });
  const query = `query(${declarations.join(", ")}) { ${selections.join(" ")} }`;

  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { ...ghHeaders(token), "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
    signal: defaultFetchSignal(),
  });
  if (!res.ok) throw new GitHubApiError({ status: res.status, path: "/graphql", bodyText: await res.text() });
  const body = (await res.json()) as {
    data?: Record<string, { isPrivate: boolean; defaultBranchRef: { name: string } | null; [alias: string]: unknown } | null>;
    errors?: Array<{ type?: string; path?: string[]; message?: string }>;
  };
  const unseen = new Set((body.errors ?? []).filter((e) => e.type === "NOT_FOUND" && e.path?.length === 1).map((e) => e.path![0]));
  const unexpected = (body.errors ?? []).filter((e) => !(e.type === "NOT_FOUND" && e.path?.length === 1));
  if (unexpected.length > 0 || !body.data) throw new Error(`readRepositoryFacts ${owner} failed: ${unexpected.map((e) => e.message).join("; ") || "no data"}`);

  return new Map(requests.map((request, r): [string, RepositoryFacts] => {
    const node = body.data![`r${r}`];
    if (!node || unseen.has(`r${r}`)) return [request.repo, { visible: false, private: false, defaultBranch: null, exists: {}, openPullRequests: {} }];
    const exists = Object.fromEntries(request.expressions.map((expression, e) => [expression, node[`e${e}`] != null]));
    const openPullRequests = Object.fromEntries(request.openPullRequestHeads.map((head, p) =>
      [head, (node[`p${p}`] as { nodes: Array<{ number: number; url: string }> }).nodes[0] ?? null]));
    return [request.repo, { visible: true, private: node.isPrivate === true, defaultBranch: node.defaultBranchRef?.name ?? null, exists, openPullRequests }];
  }));
}
