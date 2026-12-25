import { modelSettingsNotApplied, type FailureRecord } from "./failure-classification.js";
import type { ModelSettings } from "../model-settings.js";
import { randomUUID } from "node:crypto";
import { STAGE_NAMES, type AccountAuthMode, type StageName, type StageSelection, type StageAccount } from "../agent-config.js";
import type { AccountFallbacks, ResolvedAgentSnapshotV1 } from "../run-config.js";
import { ModelAuthClientError, type ModelAuthClient } from "../model-auth-client.js";
import {
  ClaudeCliExecutor,
  type ActivityReportingConfig,
  isPossiblyLiveChild,
  type ClaudeInvokeOptions,
} from "./executor.js";
import { CodexExecutor, CodexRecoveryRequiredError, type CodexExecutorOptions } from "./codex-executor.js";
import { homedir } from "node:os";
import { join } from "node:path";
import { CODEX_SKILLS_SUBDIR } from "./steps/install-skills.js";
import { collectedInvocations, recordInvocation, recordTimedOutInvocation, recordOpenRouterGenerations } from "./job-accounting.js";
import { createCodexPlanningDriver, createCodexReviewDriver } from "./codex-planning-adapter.js";
import {
  INVOCATION_REQUEST_USAGE_MAX,
  RUN_REQUEST_USAGE_MAX,
  sanitizeAttribution,
  attrId,
  type InvocationAttributionV1,
  type InvokeParams,
  type LLMExecutor,
  type LLMResult,
  type LogLevel,
  type ProviderUseRow,
  type RunTelemetry,
} from "./types.js";
import { startOpenRouterMeter, meteredCostUsd, withMeterNoProxy, type OpenRouterMeter, type OpenRouterMeterCall, type StartOpenRouterMeterOptions } from "./openrouter-meter.js";

/** One fixed warning when the loopback meter cannot start; the run then reaches OpenRouter directly. */
const OPENROUTER_METER_START_WARNING = "[codex] OpenRouter meter could not start; sending calls straight to OpenRouter";

/** Complete telemetry with no observed usage; the metered cost fills `costUsd` at the call site. */
function emptyTelemetry(outcome: RunTelemetry["outcome"]): RunTelemetry {
  return { outcome, numTurns: null, durationMs: null, costUsd: null, tokensIn: null, tokensOut: null };
}

/** The meter's `/api/v1` origin without that last segment: Claude Code appends its own `/v1/messages`. */
function claudeMeterBaseUrl(meterBaseUrl: string): string {
  return meterBaseUrl.replace(/\/v1$/, "");
}

/**
 * Stage map (AII-959). Callers pass the explicit `agentStage`; the diagnostic `stage` label
 * (e.g. "implement", "review", "plan-probe") is never parsed.
 *   planning probes and planning generation -> planning
 *   code changes and post-push fixes        -> implementation
 *   verdicts, internal/advisory reviewers, read-only post-mortems -> review
 */
export class AgentStageError extends Error {
  readonly code = "AGENT_STAGE_INVALID";
  constructor(message: string) {
    super(message);
    this.name = "AgentStageError";
  }
}

/**
 * A shared profile or the workspace may still have a live child, or its credential checkpoint is uncertain.
 * Until a human or the recovery path clears it, no stage may start another invocation on that profile.
 */
export class AgentRecoveryRequiredError extends Error {
  readonly code = "AGENT_RECOVERY_REQUIRED";
  readonly reason: "child_possibly_live" | "held";
  readonly profileId: string;
  constructor(reason: AgentRecoveryRequiredError["reason"], profileId: string) {
    super(`Agent invocation requires recovery: ${reason}`);
    this.name = "AgentRecoveryRequiredError";
    this.reason = reason;
    this.profileId = profileId;
  }
}

type ClaudeLike = { invoke(params: InvokeParams, options?: ClaudeInvokeOptions): Promise<LLMResult> };

export interface StageExecutorOptions {
  callDetails?: boolean;
  /** Meter startup seam; a rejection falls back to the fixed OpenRouter endpoint. */
  startMeter?: (options?: StartOpenRouterMeterOptions) => Promise<OpenRouterMeter>;
  accountFallbacks?: AccountFallbacks;
  fallbackModels?: Partial<Record<StageName, string>>;
  workspaceDir: string;
  /** The injected legacy executor, returned untouched when no snapshot is supplied. */
  legacy: LLMExecutor;
  /** Validated immutable snapshot (`RunConfigV1.agentConfig`). Absent = legacy run. */
  snapshot?: ResolvedAgentSnapshotV1;
  /** Selected-credential client. Required when a snapshot is supplied. */
  auth?: Pick<ModelAuthClient, "invoke">;
  logLevel?: LogLevel;
  allowRepositoryWrites?: boolean;
  activityReporting?: ActivityReportingConfig;
  cancelSignal?: AbortSignal;
  /** Extra Codex executor options (spawn/sleep seams); `auth`/`profileId` are always the selected ones. */
  codexOptions?: Omit<CodexExecutorOptions, "auth" | "profileId" | "allowRepositoryWrites" | "cancelSignal" | "implementationFullAccess">;
  /** Validated operator-approved ephemeral full-access policy (AII-1437). Reaches only the `exec` Codex executor, which
   *  applies it to `agentStage === "implementation"`; the planning app-server executor never receives it. */
  implementationFullAccess?: true;
  /** Construction seams, mainly for tests. Each is called at most once per executor (Codex: per profile). */
  createClaude?: () => ClaudeLike;
  /** `openrouterSessionId` is the runner-process sticky-routing id, passed through from the stage options. */
  createCodex?: (profileId: string, openrouterSessionId: string) => LLMExecutor;
  /**
   * One non-secret OpenRouter sticky-routing id per runner process, generated by `prepareConfiguredRun`.
   * Stage executors in that process share it; dispatched planning and implementation differ. Absent = a new one.
   */
  openrouterSessionId?: string;
  /**
   * Per-model saved body parameters, Claude Code environment variables, and context sizes, keyed by
   * the exact model id of a call. Absent = no settings: no body or env is added and no context size is overridden.
   */
  modelSettings?: ModelSettings;
}

/** Provider failures that permit trying the next configured account. Every stage may move; an `otherRow` call (the plan check or the review check) never does. */
export const ACCOUNT_FALLBACK_CODES: ReadonlySet<string> = new Set([
  "ACCOUNT_USAGE_LIMIT", "PROVIDER_AUTH", "PROVIDER_CONFIG",
]);

/** Decide account rotation from public metadata only. Used profiles retain insertion order. */
export function nextAccount(fallbacks: readonly StageAccount[] | undefined, used: ReadonlySet<string>, failure?: Pick<FailureRecord, "code">):
  | { kind: "switch"; to: StageAccount }
  | { kind: "exhausted"; profiles: string[] }
  | { kind: "none" } {
  if (!failure || !ACCOUNT_FALLBACK_CODES.has(failure.code)) return { kind: "none" };
  const to = fallbacks?.find(entry => !used.has(entry.accountProfileId));
  return to ? { kind: "switch", to } : { kind: "exhausted", profiles: [...used] };
}

/**
 * Account for one transient `otherRow` call (AII-2562); `undefined` means "use the stage's own selection".
 * The plan check and the review check use it. A list with no `otherRow` mark means the stage's A/B
 * test is off, so the check uses the stage's own (possibly moved-to) account and model. With a marked
 * entry, the check must not run on the stage's own model, so it takes the first fallback entry in list
 * order whose model differs from `stageModel`. An account the stage has already used stays eligible.
 * With no entry whose model differs, the stage's own account is used.
 */
export function selectOtherRowAccount(fallbacks: readonly StageAccount[] | undefined, stageModel: string): StageAccount | undefined {
  if (!fallbacks || !fallbacks.some(entry => entry.otherRow === true)) return undefined;
  return fallbacks.find(entry => entry.model !== stageModel);
}

/**
 * Returns `legacy` itself for a legacy run, or a decorator that selects the Claude or Codex
 * executor per call from the snapshot's stage selection. One executor instance is cached per
 * agent/profile so invocation sequences and activity producer ids persist across calls. The
 * selector never finishes or disposes a profile; that is a runner lifecycle responsibility.
 */
export function createStageExecutor(options: StageExecutorOptions): LLMExecutor {
  const { snapshot } = options;
  if (!snapshot) return options.legacy;
  if (!options.auth) throw new AgentStageError("A stage snapshot requires a model auth client");
  const auth = options.auth;

  const effectiveAccounts = new Map<StageName, StageAccount>();
  const usedAccounts = new Map<StageName, Set<string>>();
  const switchOnFailure = (stage: StageName, failure?: FailureRecord) => {
    const current = effectiveAccounts.get(stage)?.accountProfileId ?? snapshot.stages[stage].accountProfileId;
    const used = usedAccounts.get(stage) ?? new Set([current]);
    usedAccounts.set(stage, used);
    const decision = nextAccount(options.accountFallbacks?.[stage], used, failure);
    if (!failure) return;
    if (decision.kind === "switch") {
      // Validate the next public projection before it can enter a marker, notice or log.
      const to = decision.to;
      const selection = { ...snapshot.stages[stage], ...to };
      const profile = { ...snapshot.profiles[stage], ...to, id: to.accountProfileId, revision: to.profileRevision };
      if (!sanitizeAttribution(staticAttribution(snapshot, stage, selection, profile, "account-switch", null))) {
        throw new AgentStageError("The fallback selection cannot be attributed safely; refusing to run it");
      }
      used.add(decision.to.accountProfileId);
      effectiveAccounts.set(stage, decision.to);
      effectiveModels.delete(stage);
      failure.accountFallback = { stage, from: current, to: decision.to.accountProfileId };
      console.log(`[account-fallback] stage=${stage} from=${current} to=${decision.to.accountProfileId} after=${failure.code}`);
    } else if (decision.kind === "exhausted" && failure.code === "ACCOUNT_USAGE_LIMIT") {
      failure.message = `Usage limit reached on every account: ${decision.profiles.join(", ")}`;
      failure.evidence.llmErrorMessage = failure.message;
    }
    switchOnOverload(stage, failure);
  };
  const effectiveModels = new Map<StageName, string>();
  const switchOnOverload = (stage: StageName, failure?: FailureRecord) => {
    const account = effectiveAccounts.get(stage);
    if (account && (account.agent !== snapshot.stages[stage].agent || account.provider !== snapshot.stages[stage].provider)) return;
    const from = account?.model ?? snapshot.stages[stage].model;
    const to = options.fallbackModels?.[stage];
    if (failure?.code !== "PROVIDER_OVERLOADED" || !to || to === from || effectiveModels.has(stage)) return;
    effectiveModels.set(stage, to);
    failure.modelFallback = { stage, from, to };
    const safeModel = (model: string) => SAFE_LABEL_RE.test(model) && !SECRET_SHAPE_RE.test(model) ? model : "unknown-model";
    console.log(`[model-fallback] stage=${stage} from=${safeModel(from)} to=${safeModel(to)} after=PROVIDER_OVERLOADED`);
  };

  // Pass the runner process's id to each Codex executor below; implementation and review share it.
  // Dispatched planning has its own id. Without a supplied id, generate one for this stage executor.
  const openrouterSessionId = options.openrouterSessionId ?? randomUUID();
  let claude: ClaudeLike | undefined;
  // Profiles held for recovery, shared by every stage (and agent) that selects them. The Claude child runs in
  // the one workspace, so a possibly-live Claude child also blocks every later Claude invocation.
  const heldProfiles = new Map<string, Error>();
  let claudeHeld: AgentRecoveryRequiredError | null = null;
  const codexByProfile = new Map<string, LLMExecutor>();

  const getClaude = (): ClaudeLike =>
    (claude ??=
      options.createClaude?.() ??
      new ClaudeCliExecutor(
        options.workspaceDir,
        options.logLevel ?? "summary",
        options.allowRepositoryWrites ?? false,
        undefined,
        undefined,
        options.activityReporting,
      ));
  // Planning and review have their own Codex executors and argv: the native app-server path (read-only sandbox,
  // shell and unified exec disabled). Planning's host tools are repo_read/repo_search/comments_write (confined to
  // ai-output/comments); review's are repo_read/repo_search only. Implementation keeps the `codex exec` path with
  // its own sandbox. Cached per profile and kind, so no stage reuses another's transport or policy.
  const getCodex = (profileId: string, stage: StageName, implementationFullAccess: true | undefined): LLMExecutor => {
    const kind = stage === "planning" || stage === "review" ? stage : "exec";
    const key = `${kind}:${profileId}`;
    let ex = codexByProfile.get(key);
    if (!ex) {
      ex =
        options.createCodex?.(profileId, openrouterSessionId) ??
        new CodexExecutor(options.workspaceDir, {
          ...options.codexOptions,
          ...(kind !== "exec"
            ? {
                // A supplied driver is honoured only when its policy matches the stage.
                protocolDriver:
                  options.codexOptions?.protocolDriver &&
                  (options.codexOptions.protocolDriver.policy === kind ||
                    (kind === "planning" && options.codexOptions.protocolDriver.policy === undefined))
                    ? options.codexOptions.protocolDriver
                    : kind === "planning"
                      ? createCodexPlanningDriver()
                      : createCodexReviewDriver(),
                trustedSkillsDir: options.codexOptions?.trustedSkillsDir ?? join(homedir(), CODEX_SKILLS_SUBDIR),
                implementationFullAccess: undefined,
              }
            : {
                protocolDriver: undefined,
                trustedSkillsDir: undefined,
                ...(implementationFullAccess === true ? { implementationFullAccess: true as const } : {}),
              }),
          auth,
          profileId,
          allowRepositoryWrites: options.allowRepositoryWrites,
          cancelSignal: options.cancelSignal,
          openrouterSessionId,
        });
      codexByProfile.set(key, ex);
    }
    return ex;
  };

  return {
    async invoke(params: InvokeParams): Promise<LLMResult> {
      const stage = requireStage(params.agentStage);
      // A transient other-row call (the plan check or the review check) uses a frozen entry from this
      // stage's fallback list for this call only. The `otherRow` mark means the stage's A/B test is on;
      // without a marked entry the check uses the stage's own (possibly moved-to) account and model.
      // With one, it uses the first entry whose model differs from the stage's current model, so the
      // check never reviews the stage's own model (AII-2562). It never enters
      // `effectiveAccounts`/`effectiveModels`/`usedAccounts`, so a later call keeps the stage's own
      // selection even when this one fails (AII-2525).
      const otherRowAccount = params.otherRow
        ? selectOtherRowAccount(
            options.accountFallbacks?.[stage],
            effectiveModels.get(stage) ?? effectiveAccounts.get(stage)?.model ?? snapshot.stages[stage].model,
          )
        : undefined;
      const account = otherRowAccount ?? effectiveAccounts.get(stage);
      const selection = {
        ...snapshot.stages[stage], ...account,
        model: otherRowAccount?.model ?? effectiveModels.get(stage) ?? account?.model ?? snapshot.stages[stage].model,
      };
      const profile = account ? { ...snapshot.profiles[stage], ...account, id: account.accountProfileId, revision: account.profileRevision } : snapshot.profiles[stage];
      let implementationFullAccess: true | undefined;
      if (stage === "implementation") {
        const agent = selection.agent;
        switch (agent) {
          case "codex": implementationFullAccess = options.implementationFullAccess; break;
          case "claude": break; // Claude has no inner OS sandbox to change.
          default: {
            const exhaustive: never = agent;
            throw new AgentStageError(`Unsupported implementation agent: ${exhaustive}`);
          }
        }
      }
      const invocationId = `${stage}-${randomUUID()}`;
      // Validate the static projection before any auth acquisition or spawn: a rejected model, id or limit
      // fails closed with a fixed message and never reaches a child or a result.
      const base = sanitizeAttribution(staticAttribution(snapshot, stage, selection, profile, invocationId, limitFor(selection, params)));
      if (!base) throw new AgentStageError("The stage selection cannot be attributed safely; refusing to run it");
      const attribute = (outcomeHint: InvocationAttributionV1["outcome"], telemetry?: RunTelemetry): InvocationAttributionV1 =>
        withOutcome(base, outcomeHint, telemetry);
      // Snapshot values always win; caller and repository model/timeout values are discarded.
      const call: InvokeParams = { ...params, model: selection.model, invocationTimeoutMs: selection.invocationTimeoutMs };
      delete call.openrouterBaseUrl;
      delete call.codexConfig;
      // Codex has a timeout, not a native turn cap: never forward one.
      if (selection.agent === "codex") delete call.maxTurns;

      // An own-key lookup by the exact model id of this call: a fallback or A/B model uses its own
      // entry, and an inherited key is ignored. A save changes one model entry; the run config
      // carries the runner's full settings map.
      const settings = options.modelSettings && Object.hasOwn(options.modelSettings, selection.model)
        ? options.modelSettings[selection.model]
        : undefined;
      if (selection.agent === "codex") {
        const codexConfig = settings?.codexConfig;
        // A per-call effort replaces the saved effort and keeps the model's other settings.
        if (params.effort) call.codexConfig = { ...codexConfig, model_reasoning_effort: params.effort };
        else if (codexConfig) call.codexConfig = codexConfig;
      }
      // An empty body asks for nothing, so it behaves like no body.
      const addBody = settings?.body && Object.keys(settings.body).length > 0 ? settings.body : undefined;
      const contextTokens = settings?.contextTokens;

      // False until the guards pass: a hold rejection never reached an executor, so it is not a model call.
      let reachedExecutor = false;
      let meter: OpenRouterMeter | undefined;
      let meterAttempted = false;
      let calls: OpenRouterMeterCall[] | undefined;
      // The provider rows are this meter's, and only an OpenRouter call surfaces them: the direct
      // Anthropic/OpenAI proxy is the same meter and its rows are not OpenRouter provider data.
      const providerRows = (): ProviderUseRow[] | undefined => {
        if (!meterAttempted) return undefined;
        try {
          return meter?.providerUse() ?? [];
        } catch {
          return undefined;
        }
      };
      try {
        const profileId = selection.accountProfileId;
        const heldBy = heldProfiles.get(profileId);
        if (heldBy) {
          throw selection.agent === "codex"
            ? new CodexRecoveryRequiredError("held")
            : new AgentRecoveryRequiredError("held", profileId);
        }
        if (selection.agent === "claude" && claudeHeld) throw claudeHeld;
        // Bedrock cannot use the HTTP body-parameter proxy. Fail before auth checkout.
        if (addBody && selection.provider === "bedrock") {
          throw modelSettingsNotApplied(stage, `model settings cannot be applied: provider ${selection.provider} is not supported`);
        }
        if (selection.provider === "openrouter") {
          meterAttempted = true;
          try {
            meter = await (options.startMeter ?? startOpenRouterMeter)({
              sessionId: openrouterSessionId,
              routerMetadata: true,
              dropToolResultErrors: true,
              ...(addBody ? { addBody: { [selection.model]: addBody } } : {}),
            });
            call.openrouterBaseUrl = meter.baseUrl;
          } catch {
            // With a saved body the meter is the only place it can be applied, so a start failure
            // stops the call. Without one the run reaches OpenRouter directly, as before.
            if (addBody) throw modelSettingsNotApplied(stage, "model settings cannot be applied: the OpenRouter meter did not start");
            console.warn(OPENROUTER_METER_START_WARNING);
          }
        }
        if (addBody && selection.provider !== "openrouter") {
          try {
            meter = await (options.startMeter ?? startOpenRouterMeter)({
              upstream: selection.agent === "claude" ? "https://api.anthropic.com" : "https://api.openai.com",
              addBody: { [selection.model]: addBody },
            });
            if (selection.agent === "codex") call.openrouterBaseUrl = `${new URL(meter.baseUrl).origin}/v1`;
          } catch {
            throw modelSettingsNotApplied(stage, "model settings cannot be applied: the proxy did not start");
          }
        }
        reachedExecutor = true;
        let result: LLMResult;
        if (selection.agent === "claude") {
          // If the child cannot be proven dead the callback must never settle: the client checkpoints on both
          // return and throw, which would persist stale session state, release the profile and let another
          // child start beside a live one. The pending invoke keeps the profile "invoking"; the race below
          // gives the caller a bounded recovery-required error instead of waiting on it.
          let signalRecovery: (err: Error) => void = () => {};
          const recovery = new Promise<never>((_, reject) => (signalRecovery = reject));
          const invocation = auth.invoke(profileId, async (selected) => {
            try {
              // A started meter serves Claude too: point it at the meter's origin and keep loopback
              // traffic off any proxy. The meter forwards each path unchanged to the fixed origin.
              const baseEnv = meter
                ? withMeterNoProxy({ ...selected.env, ANTHROPIC_BASE_URL: selection.provider === "openrouter" ? claudeMeterBaseUrl(meter.baseUrl) : new URL(meter.baseUrl).origin })
                : selected.env;
              // The context size comes only from this model's settings, on any provider. Set
              // independently of the meter: a failed meter start leaves the run on the direct
              // endpoint, which still has the model's larger window.
              const env = {
                ...baseEnv,
                ...settings?.env,
                // A per-call effort replaces the saved effort after the model's own env.
                ...(params.effort ? { CLAUDE_CODE_EFFORT_LEVEL: params.effort } : {}),
                ...(contextTokens === undefined ? {} : { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(contextTokens) }),
                // A review call never loads CLAUDE.md (managed, user or project memory): Claude Code
                // otherwise adds this repository's ~49 KB file to every request, and the reviewer
                // needs the diff, not the guide (AII-2358). Per invocation, so planning and
                // implementation still load it. The pinned 2.1.293 CLI honours this variable.
                ...(stage === "review" ? { CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" } : {}),
              };
              return await getClaude().invoke(call, { env });
            } catch (err) {
              if (isPossiblyLiveChild(err)) {
                const held = new AgentRecoveryRequiredError("child_possibly_live", profileId);
                heldProfiles.set(profileId, held);
                claudeHeld = held;
                signalRecovery(Object.assign(held, { cause: err }));
                return new Promise<LLMResult>(() => {});
              }
              throw err;
            }
          });
          invocation.catch(() => {});
          result = await Promise.race([invocation, recovery]);
        } else {
          result = await getCodex(profileId, stage, implementationFullAccess).invoke(call);
        }
        if (addBody && meter?.refused()) {
          throw modelSettingsNotApplied(stage, `model settings could not be applied to this request: ${meter.settingsProblem()}`);
        }
        if (meterAttempted) {
          calls = meter?.calls();
          result = { ...result, telemetry: {
            ...(result.telemetry ?? emptyTelemetry(result.exitCode === 0 ? "success" : "error")),
            costUsd: meter ? meteredCostUsd(calls!) : null,
          } };
        }
        const settingsProblem = addBody ? meter?.settingsProblem() : null;
        if ((result.failure || result.exitCode !== 0) && settingsProblem) result = { ...result, settingsProblem };
        const telemetry = result.telemetry;
        // An other-row call is deliberately transient: it must not move the stage's own
        // account or model for a later call, so it never rotates or switches model.
        if (!params.otherRow) switchOnFailure(stage, result.failure);
        const attribution = attribute(result.failure ? "error" : "success", telemetry);
        recordInvocationOf(attribution, telemetry, result.attempts, result.failure, options.callDetails, params, providerRows());
        recordGenerationsOf(invocationId, calls);
        return withAttribution(stripResultRows(result), attribution);
      } catch (err) {
        // A Codex executor that holds (child not terminated, auth sync or checkpoint uncertain) holds the
        // profile for every stage; the error itself propagates unchanged.
        if (err instanceof CodexRecoveryRequiredError) heldProfiles.set(selection.accountProfileId, err);
        const category = (err as { category?: unknown } | null)?.category;
        if (category === "checkpoint_uncertain" || category === "checkpoint_rejected") {
          heldProfiles.set(selection.accountProfileId, err as Error);
        }
        // Recovery markers must reach the configured-run owner so it keeps the profile held.
        const recoveryRequired = err instanceof CodexRecoveryRequiredError
          || err instanceof AgentRecoveryRequiredError
          || isPossiblyLiveChild(err)
          || category === "checkpoint_uncertain" || category === "checkpoint_rejected";
        if (!recoveryRequired && addBody && meter?.refused()) {
          err = modelSettingsNotApplied(stage, `model settings could not be applied to this request: ${meter.settingsProblem()}`);
        }
        if (account && err instanceof ModelAuthClientError) {
          // Checkout errors have fixed, public categories, never credential-bearing messages.
          Object.assign(err, { failure: {
            category: "auth", code: `MODEL_AUTH_${err.category.toUpperCase()}`,
            stage, attempt: 1, retryable: false, message: err.message,
            evidence: { truncated: false },
          } satisfies FailureRecord });
        }
        if (err instanceof Error || (typeof err === "object" && err !== null)) {
          const settingsProblem = addBody ? meter?.settingsProblem() : null;
          if (settingsProblem) Object.assign(err, { settingsProblem });
          if (meterAttempted) {
            calls = meter?.calls();
            Object.assign(err, { telemetry: {
              ...((err as { telemetry?: RunTelemetry }).telemetry ?? emptyTelemetry("error")),
              costUsd: meter ? meteredCostUsd(calls!) : null,
            } });
          }
          if (reachedExecutor && !params.otherRow) switchOnFailure(stage, (err as { failure?: FailureRecord }).failure);
          const carried = (err as { telemetry?: RunTelemetry }).telemetry;
          const attribution = attribute("error", carried);
          Object.assign(err, { attribution });
          if (carried) carried.attribution = attribution;
          if (reachedExecutor) recordInvocationOf(attribution, carried, (err as { attempts?: number }).attempts, (err as { failure?: FailureRecord } | null)?.failure, options.callDetails, params, providerRows());
          if (carried) Object.assign(err, { telemetry: stripRows(carried) });
          recordGenerationsOf(invocationId, calls);
        }
        throw err;
      } finally {
        try { await meter?.close(); } catch { /* Best-effort: preserve the invocation outcome. */ }
      }
    },
  };
}

export interface LegacyRecordingOptions {
  callDetails?: boolean;
  /**
   * The resolved model of the run (`claudeModel || workflowModel || DEFAULT_MODEL` in `run-autonomous.ts`).
   * Forwarded to the legacy executor when the call supplies no non-empty `model`, so the subprocess runs
   * the model the attribution charges; a call's own non-empty `params.model` (a per-phase override such
   * as `.ai-implement/config.yml` `models.review`) is forwarded and charged instead.
   */
  model: string;
  /** The legacy subprocess's provider; defaults to `anthropic`. A legacy Bedrock run sets `bedrock`. */
  provider?: "anthropic" | "bedrock";
  /**
   * The legacy subprocess's credential: `bedrock` for a Bedrock run, otherwise `claude-subscription`
   * when `CLAUDE_CODE_OAUTH_TOKEN` is set, else `anthropic-api-key`.
   */
  authMode: AccountAuthMode;
}

/**
 * Wraps a legacy (no-snapshot) executor so every model call is recorded for the job's result.
 * The legacy executor's parameters, results and errors pass through unchanged; only the run-scoped
 * invocation list grows. The identity is a placeholder — `snapshotId` is `"legacy"` and `profileId`
 * is null — because a legacy run has no snapshot; the orchestrator discards runner identities and
 * stores its own placeholders (`src/agent-usage.ts`).
 */
export function createLegacyRecordingExecutor(legacy: LLMExecutor, options: LegacyRecordingOptions): LLMExecutor {
  return {
    async invoke(params: InvokeParams): Promise<LLMResult> {
      const stage = legacyStage(params.agentStage);
      // Charge the model the call actually sends: a per-phase override (non-empty `params.model`)
      // wins, otherwise the run's resolved model. Forward the same value, or a call that omitted the
      // model would make the CLI fall back to its own default while the attribution named another.
      const model = typeof params.model === "string" && params.model.length > 0 ? params.model : options.model;
      const forwarded: InvokeParams = { ...params, model };
      // Record even when the projection is invalid: `postRunnerResult` drops a malformed record and
      // reports `invocationsDropped`, keeping the job's usage `partial` instead of silently complete.
      const attribution = {
        version: 1,
        invocationId: `${stage}-${randomUUID()}`,
        stage,
        snapshotId: "legacy",
        agent: "claude",
        provider: options.provider ?? "anthropic",
        model,
        profileId: null,
        authMode: options.authMode,
        limit: params.maxTurns != null ? { kind: "max_turns", value: params.maxTurns } : null,
        outcome: "unknown",
        usage: null,
      } satisfies InvocationAttributionV1;
      const recorded = sanitizeAttribution(attribution) ?? attribution;
      try {
        const result = await legacy.invoke(forwarded);
        recordInvocationOf(withOutcome(recorded, result.failure ? "error" : "success", result.telemetry), result.telemetry, result.attempts, result.failure, options.callDetails, params);
        return stripResultRows(result);
      } catch (err) {
        const carried = (err as { telemetry?: RunTelemetry } | null)?.telemetry;
        recordInvocationOf(withOutcome(recorded, "error", carried), carried, (err as { attempts?: number } | null)?.attempts, (err as { failure?: FailureRecord } | null)?.failure, options.callDetails, params);
        if (carried) Object.assign(err as object, { telemetry: stripRows(carried) });
        throw err;
      }
    },
  };
}

/** A legacy call's stage; every current call passes one, so implementation is only a safety value. */
function legacyStage(value: unknown): StageName {
  return typeof value === "string" && (STAGE_NAMES as readonly string[]).includes(value) ? (value as StageName) : "implementation";
}

/** Adds one finished (or failed) invocation to the job's accounting list; missing usage stays null, never 0. */
function recordInvocationOf(attribution: InvocationAttributionV1, telemetry: RunTelemetry | undefined, attempts: number | undefined, failure?: FailureRecord, callDetails?: boolean, params?: InvokeParams, providerUse?: ProviderUseRow[]): void {
  if (failure?.code === "INVOCATION_TIMEOUT") recordTimedOutInvocation(attribution.invocationId);
  const count = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  recordInvocation({
    attribution,
    ...(callDetails ? { details: {
      kind: attrId(params?.callKind) ? params.callKind : null,
      turns: Number.isSafeInteger(telemetry?.numTurns) && telemetry!.numTurns! >= 0 ? telemetry!.numTurns : null,
      durationMs: count(telemetry?.durationMs) === null ? null : Math.round(telemetry!.durationMs!),
      requestUsage: checkedRows(telemetry),
      ...(providerUse && providerUse.length > 0 ? { providerUse } : {}),
    } } : {}),
    cacheReadTokens: count(telemetry?.cacheReadTokens),
    cacheCreationTokens: count(telemetry?.cacheCreationTokens),
    attempts: Number.isSafeInteger(attempts) && (attempts as number) >= 1 ? (attempts as number) : 1,
  });
}

function stripRows(telemetry: RunTelemetry): RunTelemetry {
  if (!("requestUsage" in telemetry)) return telemetry;
  const { requestUsage: _rows, ...rest } = telemetry;
  return rest;
}

function stripResultRows(result: LLMResult): LLMResult {
  return result.telemetry && "requestUsage" in result.telemetry
    ? { ...result, telemetry: stripRows(result.telemetry) } : result;
}

function checkedRows(telemetry: RunTelemetry | undefined): Exclude<RunTelemetry["requestUsage"], undefined> {
  const rows = telemetry?.requestUsage;
  if (rows == null) return null;
  if (rows.length === 0 && (telemetry!.tokensIn == null || telemetry!.tokensOut == null)) return null;
  const sums = rows.reduce<number[]>((acc, row) => acc.map((v, i) => v + row[i]!), [0, 0, 0, 0]);
  const call = [telemetry!.tokensIn, telemetry!.cacheReadTokens ?? null, telemetry!.cacheCreationTokens ?? null, telemetry!.tokensOut];
  const previous = collectedInvocations().reduce((n, r) => n + (r.details?.requestUsage?.length ?? 0), 0);
  const reason = rows.length > INVOCATION_REQUEST_USAGE_MAX ? "call_row_limit"
    : previous + rows.length > RUN_REQUEST_USAGE_MAX ? "run_row_limit"
    : call[0] == null || call[3] == null ? "missing_token_sums"
    : sums.some((v, i) => call[i] != null && v !== call[i]) ? "token_sum_mismatch" : null;
  if (reason) {
    console.warn(`[runner] requestUsage rejected ${JSON.stringify({ reason, rowCount: rows.length, columnSums: sums, callSums: call })}`);
    return null;
  }
  return rows;
}

/**
 * Appends this invocation's non-null OpenRouter generation ids to the run-scoped collector, tagged with
 * the invocation id. Calls without an id (a reply that never reported one) are skipped; no ids means no
 * entry in the collector when nothing was metered.
 */
function recordGenerationsOf(invocationId: string, calls: readonly OpenRouterMeterCall[] | undefined): void {
  const generationIds = (calls ?? [])
    .map((call) => call.generationId)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  if (generationIds.length > 0) recordOpenRouterGenerations({ invocationId, generationIds });
}

function requireStage(value: unknown): StageName {
  if (typeof value === "string" && (STAGE_NAMES as readonly string[]).includes(value)) return value as StageName;
  throw new AgentStageError("A configured run requires an explicit known agentStage (planning, implementation or review)");
}

function limitFor(selection: StageSelection, params: InvokeParams): InvocationAttributionV1["limit"] {
  if (selection.agent === "codex") return { kind: "timeout_ms", value: selection.invocationTimeoutMs };
  return params.maxTurns != null ? { kind: "max_turns", value: params.maxTurns } : null;
}

function staticAttribution(
  snapshot: ResolvedAgentSnapshotV1,
  stage: StageName,
  selection: StageSelection,
  profile: ResolvedAgentSnapshotV1["profiles"][StageName],
  invocationId: string,
  limit: InvocationAttributionV1["limit"],
): InvocationAttributionV1 {
  return {
    version: 1,
    invocationId,
    stage,
    snapshotId: snapshot.snapshotId,
    agent: selection.agent,
    provider: selection.provider,
    model: selection.model,
    profileId: profile.id,
    authMode: profile.authMode,
    limit,
    outcome: "unknown",
    usage: null,
  };
}

/** Adds outcome and usage to an already-validated static projection; unusable usage is stripped, nothing else changes. */
function withOutcome(
  base: InvocationAttributionV1,
  outcomeHint: InvocationAttributionV1["outcome"],
  telemetry?: RunTelemetry,
): InvocationAttributionV1 {
  const tokensIn = telemetry?.tokensIn ?? null;
  const tokensOut = telemetry?.tokensOut ?? null;
  const costUsd = telemetry?.costUsd ?? null;
  const present = (tokensIn !== null ? 1 : 0) + (tokensOut !== null ? 1 : 0);
  const full: InvocationAttributionV1 = {
    ...base,
    outcome: telemetry && !(outcomeHint === "error" && telemetry.outcome === "success") ? telemetry.outcome : outcomeHint,
    usage: telemetry
      ? {
          availability: present === 2 ? "complete" : present === 1 ? "partial" : "unavailable",
          tokensIn,
          tokensOut,
          costUsd,
          costStatus: costUsd === null ? "unavailable" : "reported",
        }
      : null,
  };
  return sanitizeAttribution(full) ?? { ...base, outcome: outcomeHint, usage: null };
}

function withAttribution(result: LLMResult, attribution: InvocationAttributionV1): LLMResult {
  return {
    ...result,
    attribution,
    ...(result.telemetry ? { telemetry: { ...result.telemetry, attribution } } : {}),
  };
}

const SAFE_LABEL_RE = /^[\x21-\x7e]{1,128}$/;
const SECRET_SHAPE_RE = /(sk-[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_-]{10,}|ghp_|gho_|ghs_|xox[bp]-)/i;

/** Displayable `agent/model` label from an attribution or selection; never includes credential or session data. */
export function safeModelLabel(source: Pick<InvocationAttributionV1, "agent" | "model">): string {
  const model = SAFE_LABEL_RE.test(source.model) && !SECRET_SHAPE_RE.test(source.model) ? source.model : "unknown-model";
  return `${source.agent}/${model}`;
}

/** Displayable limit label: Codex has an elapsed-time limit, Claude a native turn cap. Null limit is "no limit". */
export function safeLimitLabel(limit: InvocationAttributionV1["limit"]): string {
  if (!limit || !Number.isFinite(limit.value) || limit.value <= 0) return "no limit";
  if (limit.kind === "timeout_ms") return `timeout ${Math.round(limit.value / 1000)}s`;
  return `${Math.floor(limit.value)} turns`;
}
