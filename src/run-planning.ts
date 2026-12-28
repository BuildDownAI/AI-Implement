import { readFileSync, existsSync, readdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { parseWorkflowMd } from "./workflow-md.js";
import { buildRunnerResultBody, postRunnerResult } from "./runner-result.js";
import { decodeRunConfig, type ResolvedAgentSnapshotV1 } from "./run-config.js";
import { ConfiguredRunError, type RunnerCallTool, type RunAutonomousOptions, hasConfiguredIntent, prepareConfiguredRun, validateBorrowedConfiguredRun, type ConfiguredRun, type ConfiguredRunOptions } from "./run-autonomous.js";
import { CodexRecoveryRequiredError } from "./pipeline/codex-executor.js";
import { ClaudeCliExecutor } from "./pipeline/executor.js";
import type { InvocationAttributionV1, InvokeParams, LLMExecutor, LLMResult } from "./pipeline/types.js";
import { DEFAULT_MODEL } from "./pipeline/default-model.js";
import { installSkills, skillAgentsForSnapshot } from "./pipeline/steps/install-skills.js";
import { cloneReferenceRepos } from "./pipeline/steps/reference-repos.js";
import { buildReferenceReposSection, type ReferenceRepo, type ReferenceRepoResult } from "./reference-repos.js";
import { setupPlanningWritePolicy, type PlanningSkillInput, type PlanningWritePolicy } from "./planning-write-policy.js";
import { resetJobAccounting } from "./pipeline/job-accounting.js";
import type { FailureRecord } from "./pipeline/failure-classification.js";
import { buildStudyBlock, removeCommentFiles, runPlanningStudy, type PlanningStudyIssue, type PlanningStudyResult } from "./planning-study.js";
import { runPlanCheck, type PlanCheckCallFields } from "./plan-check.js";

export type PlanningExecutorResult = { status: number | null; stdout: string; stderr: string };
export type PlanningExecutor = (
  prompt: string,
  args: string[],
  cwd: string,
) => PlanningExecutorResult | Promise<PlanningExecutorResult>;

/** Asynchronous stage executor type for configured runs (AII-944); still referenced by the local full-loop options. */
export type PlanningStageExecutor = (params: InvokeParams) => Promise<LLMResult>;

const PLANNING_MAX_BUFFER = 100 * 1024 * 1024;

/** Async so the runner service's event loop keeps answering Restate while `claude` runs. Never rejects. */
const defaultExecutor: PlanningExecutor = (prompt, args, cwd) =>
  new Promise((resolve) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (r: PlanningExecutorResult) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("claude", [...args, "-p", prompt], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      finish({ status: null, stdout: "", stderr: err instanceof Error ? err.message : String(err) });
      return;
    }
    const collect = (into: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length;
      if (size > PLANNING_MAX_BUFFER) {
        child.kill();
        return;
      }
      into.push(chunk);
    };
    child.stdout?.on("data", collect(stdout));
    child.stderr?.on("data", collect(stderr));
    child.on("error", (err) => finish({ status: null, stdout: "", stderr: err.message }));
    child.on("close", (status) =>
      finish({ status, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() }));
  });

function requireEnv(n: string): string {
  const v = process.env[n];
  if (!v) throw new Error(`Missing required env var: ${n}`);
  return v;
}

function buildDefaultPlanningPrompt(s: Record<string, string>): string {
  return `You are a senior software architect performing a read-only planning analysis. Do NOT create branches, commits, or pull requests, and do NOT modify source files.

**Issue:** ${s.ISSUE_IDENTIFIER} — ${s.ISSUE_TITLE}

**Description:**
${s.ISSUE_DESCRIPTION}

**Parent:** ${s.PARENT}
**Siblings:** ${s.SIBLINGS}
**Dependencies:** ${s.DEPENDENCIES}

Use Read, Glob, and Grep to explore the codebase, then use Write to create structured planning comments as separate Markdown files under ai-output/comments/, prefixed with a two-digit sequence number:
  ai-output/comments/01-implementation-map.md  → "## 🗺 AI Planning: Implementation Map"
  ai-output/comments/02-acceptance-bar.md       → "## ✅ AI Planning: Acceptance Bar"
  ai-output/comments/03-risks.md                → "## ⚠️ AI Planning: Risks & Open Questions"
Do NOT post to the ticketing system; the orchestrator posts the files you write.

For the Implementation Map (01-implementation-map.md), include a Files section with canonical verb bullets (Create, Modify, Test, or Delete), each with a backtick-quoted path:
  - Modify: \`src/existing.ts\`
  - Create: \`src/new-module.ts\`
  - Test: \`src/__tests__/existing.test.ts\`

Append this machine block as the very last lines of 01-implementation-map.md (fill in the files array and risk value):
<!-- ai-implement-planning
v: 1
files: ["src/a.ts", "src/b.ts"]
risk: low|medium|high
-->`;
}

/**
 * Appended directly after a repository `PLANNING.md` body. The runner's write policy only allows
 * Write under `ai-output/comments/`, so a repo file that says to post the plan to the ticketing
 * system (or not to create files) would leave the run with no readable Markdown plan. This
 * paragraph restates the output rule and overrides any conflicting instruction in the repo file.
 * The built-in default prompt already says this and does not receive an appended copy.
 */
export const PLANNING_OUTPUT_RULE =
  "**Plan output (runner instruction):** Write the plan as Markdown files under `ai-output/comments/`, each prefixed with a two-digit sequence number (for example `01-implementation-map.md`). This replaces any other instruction about where to post the plan or whether to create files: do not post to the ticketing system, and do not skip writing the files.";

/**
 * Rules for reading files and checking the issue text.
 * Appended to every planning prompt — the built-in default and a repository `PLANNING.md` body alike — before any
 * reference-repository or past-lessons text. It names no tool and no harness, so the same rule is correct for a Claude
 * Code planning run and a Codex one; the two A/B rows receive identical text.
 */
export const PLANNING_READING_RULE =
  "**Reading files (runner instruction):** Search first to find the relevant lines. For a file of more than about 400 lines, read only the line range that you need, not the whole file. Read more of the file when the plan needs it. Do not read the same lines again.\n\n**Reading the issue (runner instruction):** The issue text can be wrong or incomplete. Find the code and docs that use what the issue changes, and the other paths that reach the same result. When the goal of the issue needs a case that the text leaves out, add the case to the Acceptance Bar as a claim and name the goal that it serves. Such a case is in scope, also when no acceptance criterion names it. When the issue is wrong about how the code works now, or a step in it does not reach the goal, record that and the code location in the risks, and add the claim that the goal needs to the Acceptance Bar. Do not widen the goal of the issue, and do not add work that a sibling issue or a dependency covers.";

export const PLANNING_DESIGN_RULE =
  "**Design (runner instruction):** Plan the simplest design that reaches the goal of the issue. First search the code for a function, module, setting or pattern that already does part of the work, and reuse it. Name each one with its path in the Implementation Map. Plan a new file, setting, table, tool or abstraction only when no existing one fits, and say why in one sentence. There is one exception: when a past lesson, a decision record or the docs say that the project moves away from something, do not build on it. Use what replaces it, and name the source.\n\n**Docs (runner instruction):** A doc that the change makes wrong, or that the repository's own rules require the change to update, is part of the work, also when the issue does not list it or limits its file list. Search all docs for statements of the old behavior. Put each such doc in the plan's file list, and say what to correct. Do not remove such a doc from a plan. Leave one out only when the issue says that a later issue updates it. Any other doc that stays true but could say more is not part of the work.";

export const PLANNING_KG_QUERIES_RULE =
  "**Knowledge graph queries (runner instruction):** After inspecting the code, settings, docs and risks relevant to the plan, add one line to the ai-implement-planning machine block: `kgQueries: [\"…\", \"…\"]`. Use a JSON list of 2 or 3 short queries, each 2 to 4 words, about a mechanism or a risk that the plan touches, for example \"registration deadlock\" or \"token expiry retry\", and not about the feature that the issue adds. The implementation run searches the project knowledge graph for past lessons with these queries.";

/**
 * The one place both planning entry points add the fixed reading and knowledge-graph rules, after prompt selection. Applying it here keeps
 * the rule after the output rule and before the reference-repository and past-lessons sections appended later.
 */
function withPlanningReadingRule(prompt: string): string {
  return `${prompt}\n\n${PLANNING_READING_RULE}\n\n${PLANNING_DESIGN_RULE}\n\n${PLANNING_KG_QUERIES_RULE}`;
}

export interface RunPlanningOptions {
  workspaceDir?: string;
  executor?: PlanningExecutor;
  fetchImpl?: typeof fetch;
  /** Construction seam for the Claude child spawn of a configured run (tests only). */
  spawnImpl?: typeof spawn;
  /**
   * Configured-run seams, passed to the shared `prepareConfiguredRun` (injected client/transport, Codex executor, trust).
   * They never bypass snapshot, bootstrap or trust validation. Production passes none: the grant comes from the envelope.
   */
  configured?: ConfiguredRunOptions;
  /** Serve-mode terminal delivery (AII-2476); absent callers keep the HTTP callback. */
  resultSink?: (body: import("./runner-callback.js").RunnerResultBody) => void | Promise<void>;
  /** Serve-mode tool request. A configured run uses it for the pre-plan study (AII-2491); without it no study runs. */
  callTool?: RunnerCallTool;
}

/** Only a bounded, credential-free category ever reaches a failure reason or diagnostic. */
const SAFE_CATEGORY_RE = /^[A-Za-z0-9_.-]{1,64}$/;

function safeCategory(value: unknown): string | null {
  return typeof value === "string" && SAFE_CATEGORY_RE.test(value) ? value : null;
}

function describeConfiguredFailure(err: unknown): string {
  const e = err as { category?: unknown; code?: unknown; reason?: unknown } | null;
  const category =
    (err instanceof ConfiguredRunError ? safeCategory(e?.reason) : null) ?? safeCategory(e?.category) ?? safeCategory(e?.code) ?? "executor_error";
  return configuredFailureText(category, err);
}

function configuredFailureText(category: string, source: unknown): string {
  const e = source as { settingsProblem?: unknown } | null;
  const reason = source instanceof CodexRecoveryRequiredError ? safeCategory(source.reason) : null;
  const settings = safeCategory(e?.settingsProblem);
  return `Configured planning failed (${category}${reason ? `.${reason}` : ""}${settings ? `; settings.${settings}` : ""})`;
}

/**
 * Installs the selected project skills before any planning executor starts. The runner's `GITHUB_TOKEN` reaches only
 * the clone child (through `gitProcessEnv`), never a model process. Bounded and non-fatal: failures only warn.
 */
function installPlanningSkills(
  skillsRepo: string | undefined,
  snapshot: ResolvedAgentSnapshotV1 | undefined,
): PlanningSkillInput | undefined {
  if (!skillsRepo) return undefined;
  try {
    const out = installSkills({
      skillsRepoUrl: skillsRepo,
      githubToken: process.env.GITHUB_TOKEN?.trim() ?? "",
      agents: skillAgentsForSnapshot(snapshot),
    });
    return out?.skillNames?.length ? { skillNames: out.skillNames } : undefined;
  } catch {
    // installSkills does not throw; planning must proceed regardless.
    return undefined;
  }
}

/**
 * Clones the project's reference repositories before any planning executor starts, as the pipeline's step does, and
 * appends their section to the prompt. Non-fatal: a failure only warns, and planning proceeds with the prompt unchanged.
 */
async function withPlanningReferenceRepos(
  prompt: string,
  inputs: { referenceRepos: ReferenceRepo[] | undefined; callbackUrl: string | null | undefined; workspaceDir: string; fetchImpl?: typeof fetch },
): Promise<{ prompt: string; results: ReferenceRepoResult[] }> {
  if (!inputs.referenceRepos?.length) return { prompt, results: [] };
  let results: ReferenceRepoResult[];
  try {
    ({ results } = await cloneReferenceRepos(inputs));
  } catch (err) {
    console.warn(`[reference-repos] planning proceeds without reference repositories: ${err instanceof Error ? err.message : String(err)}`);
    return { prompt, results: [] };
  }
  return results.length > 0 ? { prompt: `${prompt}\n\n${buildReferenceReposSection(results, "planning")}`, results } : { prompt, results };
}

const INVALID_SNAPSHOT_REASON = "Configured planning failed (invalid_snapshot)";

interface ConfiguredPlanningInput {
  workspaceDir: string;
  prompt: string;
  /** The past lessons block of the envelope: appended to the prompt unless a study list takes its place. */
  pastLessons?: string;
  /** Present only when the runner service gave `runPlanning` a `callTool`; absent means no study. */
  study?: { callTool: RunnerCallTool; issue: PlanningStudyIssue; referenceSection?: string };
  configured: ConfiguredRun;
  skills?: PlanningSkillInput;
  spawnImpl?: typeof spawn;
  /** True when this call owns the auth lifecycle and must finish it; a caller-owned client is left to the caller. */
  ownsLifecycle: boolean;
  /** True for a served run (`resultSink` and `callTool`): a successful plan then returns a deferred check. */
  serve?: boolean;
}

/**
 * The check a successful served plan hands to `runPlanning`: the plan call's executor and fields, the issue
 * the check reads, and the finish that removes the write guard and acknowledges the configured run.
 */
export interface DeferredPlanCheck {
  executor: LLMExecutor;
  callFields: PlanCheckCallFields;
  issue: PlanningStudyIssue;
  referenceSection?: string;
  turnLimit: number;
  finish: () => Promise<void>;
}

type ConfiguredPlanningOutcome =
  | { ok: true; planningContext: string; attribution?: InvocationAttributionV1; planningStudy?: PlanningStudyResult; check?: DeferredPlanCheck }
  | { ok: false; reason: string; attribution?: InvocationAttributionV1; planningStudy?: PlanningStudyResult };

/**
 * Makes one call and, when the executor moved to the next account (`failure.accountFallback`), removes the Markdown
 * the failed call left behind and makes the same call again. No counter: the executor uses each account once.
 */
async function invokeMovingAccount(executor: LLMExecutor, workspaceDir: string, params: InvokeParams): Promise<LLMResult> {
  for (;;) {
    try {
      const result = await executor.invoke(params);
      if (!result.failure?.accountFallback) return result;
    } catch (err) {
      if (!(err as { failure?: FailureRecord } | null)?.failure?.accountFallback) throw err;
    }
    removeCommentFiles(workspaceDir);
  }
}

/**
 * Configured (opted-in) planning: with a `study`, up to three study calls first, then one planning invocation, all
 * through the one shared selected stage executor with the frozen planning selection. Model and timeout come from the snapshot; legacy model sources are not consulted. Never falls back to
 * the legacy executor. A call that moves to the next account is repeated there, after the comment files of the failed
 * call are removed. Success requires a readable Markdown plan.
 *
 * A served run (AII-2478) also defers its write guard and `finish` when it returns a check: the check call
 * uses the same executor and guard, and it removes and finishes them at its end. A check that never runs
 * leaves them undone, which is safe because the machine is removed.
 */
async function invokeConfiguredPlanning(input: ConfiguredPlanningInput): Promise<ConfiguredPlanningOutcome> {
  const { workspaceDir, configured, skills } = input;
  let prompt = input.pastLessons ? `${input.prompt}\n\n${input.pastLessons}` : input.prompt;
  const selection = configured.snapshot.stages.planning;
  let completed = false;
  // The record of the pre-plan study, present as soon as a study starts so a later planner failure still sends it.
  let studyResult: PlanningStudyResult | undefined;
  // Set only when this successful served plan returns a check; the finally below then leaves the guard and finish to it.
  let deferred: DeferredPlanCheck | undefined;

  // Every configured planner gets the trusted write guard (Read/Glob/Grep plus Write confined to ai-output/comments)
  // before the executor is made: the executor moves to the next account at once, so even a Codex planner (which
  // receives no Claude flags itself) can have its next call run on a Claude account.
  let policy: PlanningWritePolicy | undefined;
  try {
    try {
      policy = setupPlanningWritePolicy(workspaceDir, skills);
    } catch {
      return { ok: false, reason: "Planning write policy could not be set up; planning was not started" };
    }
    const policyArgs = policy?.args ?? [];
    const guardedSpawn = ((cmd: string, args: readonly string[], options: never) => {
      const idx = args.lastIndexOf("-p");
      const guarded = idx < 0 ? [...args, ...policyArgs] : [...args.slice(0, idx), ...policyArgs, ...args.slice(idx)];
      return (input.spawnImpl ?? spawn)(cmd, guarded, options);
    }) as unknown as typeof spawn;

    let result: LLMResult;
    let executor: LLMExecutor;
    try {
      executor = configured.createExecutor({
        workspaceDir,
        legacy: new ClaudeCliExecutor(workspaceDir, "summary", false, guardedSpawn),
        logLevel: "summary",
      });
      const callFields = {
        model: selection.model,
        invocationTimeoutMs: selection.invocationTimeoutMs,
        agentStage: "planning" as const,
        stage: "plan",
        maxTurns: configured.turnLimit("planning") ?? 50,
      };
      if (input.study) {
        const study = await runPlanningStudy({
          executor: { invoke: (p) => invokeMovingAccount(executor, workspaceDir, p) },
          invokeBase: { ...callFields, callKind: "plan-study" },
          callTool: input.study.callTool,
          issue: input.study.issue,
          referenceSection: input.study.referenceSection,
          workspaceDir,
        });
        studyResult = study;
        if (study.list) prompt = `${input.prompt}\n\n${buildStudyBlock(study.list)}`;
      }
      result = await invokeMovingAccount(executor, workspaceDir, { prompt, ...callFields, callKind: "plan" });

      const attribution = result.attribution ?? result.telemetry?.attribution;
      const attr = attribution ? { attribution } : {};
      if (result.exitCode !== 0 || result.failure) {
        const category = safeCategory((result.failure as { code?: unknown } | undefined)?.code) ?? `exit_${result.exitCode}`;
        return {
          ok: false,
          reason: configuredFailureText(category, result),
          ...attr,
          ...(studyResult ? { planningStudy: studyResult } : {}),
        };
      }
      const planningContext = collectLocalPlanningContext(workspaceDir);
      if (!planningContext.trim()) {
        return {
          ok: false,
          reason: "Planning process exited successfully but produced no readable Markdown plan in ai-output/comments/",
          ...attr,
          ...(studyResult ? { planningStudy: studyResult } : {}),
        };
      }
      completed = true;
      if (input.serve && input.study) {
        deferred = {
          executor,
          callFields: {
            model: selection.model,
            invocationTimeoutMs: selection.invocationTimeoutMs,
            agentStage: "planning",
            stage: "plan",
          },
          issue: input.study.issue,
          referenceSection: input.study.referenceSection,
          turnLimit: configured.turnLimit("planning") ?? 50,
          finish: async () => {
            policy?.cleanup();
            if (input.ownsLifecycle) await configured.finish("completed");
          },
        };
      }
      return {
        ok: true,
        planningContext,
        ...attr,
        ...(studyResult ? { planningStudy: studyResult } : {}),
        ...(deferred ? { check: deferred } : {}),
      };
    } catch (err) {
      const attribution = (err as { attribution?: InvocationAttributionV1 } | null)?.attribution;
      return {
        ok: false,
        reason: describeConfiguredFailure(err),
        ...(attribution ? { attribution } : {}),
        ...(studyResult ? { planningStudy: studyResult } : {}),
      };
    }
  } finally {
    // A returned check owns the guard and the finish; leaving them undone until it runs is deliberate.
    if (!deferred) {
      policy?.cleanup();
      // The executor has returned or thrown, so no child is running here; a possibly-live child holds inside finish().
      if (input.ownsLifecycle) await configured.finish(completed ? "completed" : "failed");
    }
  }
}

function collectLocalPlanningContext(workspaceDir: string): string {
  const dir = join(workspaceDir, "ai-output", "comments");
  if (!existsSync(dir)) return "";
  try {
    const files = readdirSync(dir)
      .filter((n) => n.endsWith(".md"))
      .sort();
    return files.map((n) => readFileSync(join(dir, n), "utf-8")).join("\n\n");
  } catch {
    return "";
  }
}

export interface RunPlanningLocalOptions {
  workspaceDir: string;
  issueIdentifier: string;
  issueTitle: string;
  issueDescription: string;
  parent?: string;
  siblings?: string;
  dependencies?: string;
  model?: string;
  executor?: PlanningExecutor;
  /** Resolved stage snapshot (AII-944). Present = configured run; absent = legacy behavior. */
  agentConfig?: ResolvedAgentSnapshotV1;
  /** Project skills repository (envelope `skillsRepo`); absent = no install. */
  skillsRepo?: string;
  /** Project reference repositories (envelope `referenceRepos`); absent = none cloned. */
  referenceRepos?: ReferenceRepo[];
  /** Orchestrator callback the clone's token request goes to (envelope `runnerCallbackUrl`). */
  callbackUrl?: string;
  /**
   * Local configured-run sources (protected credential port, injected client, trust, Codex seam), validated by the
   * shared `prepareConfiguredRun`. A snapshot without a source fails closed. An injected `modelAuthClient` stays
   * owned by the caller, which finishes it; a client built here from a port is finished here.
   */
  configured?: ConfiguredRunOptions;
  /** Trusted env source for hosted configured grants. */
  configuredEnv?: NodeJS.ProcessEnv;
  /** @internal Borrowed configured run owned by the local full-loop wrapper. */
  prebuiltConfiguredRun?: ConfiguredRun;
  /** Construction seam for the Claude child spawn of a configured run (tests only). */
  spawnImpl?: typeof spawn;
}

export interface RunPlanningLocalResult {
  exitCode: number;
  /** Optional diagnostic attribution (AII-946/954) of the planning invocation; absent on legacy runs. */
  attribution?: InvocationAttributionV1;
  planningContext: string;
  /** True when at least one readable Markdown plan file was produced. */
  planFound: boolean;
  /** Human-readable diagnostics for plan_failed outcomes. */
  diagnostics: string;
}

export async function runPlanningLocally(
  opts: RunPlanningLocalOptions,
): Promise<RunPlanningLocalResult> {
  // An opted-in run is validated before any prompt, policy or model work; it never degrades to the legacy executor.
  let configured: ConfiguredRun | undefined;
  try {
    configured = validateBorrowedConfiguredRun(opts.prebuiltConfiguredRun, opts.agentConfig)
      ?? await prepareConfiguredRun({ env: opts.configuredEnv ?? {}, snapshot: opts.agentConfig, workspaceDir: opts.workspaceDir, options: opts.configured });
  } catch (err) {
    return { exitCode: 1, planningContext: "", planFound: false, diagnostics: describeConfiguredFailure(err) };
  }
  const subs: Record<string, string> = {
    ISSUE_ID: "",
    ISSUE_IDENTIFIER: opts.issueIdentifier,
    ISSUE_TITLE: opts.issueTitle,
    ISSUE_DESCRIPTION: opts.issueDescription,
    PARENT: opts.parent ?? "None",
    SIBLINGS: opts.siblings ?? "None",
    DEPENDENCIES: opts.dependencies ?? "None",
  };
  let model = opts.model ?? DEFAULT_MODEL;
  let prompt = buildDefaultPlanningPrompt(subs);
  const planningMdPath = join(opts.workspaceDir, "PLANNING.md");
  if (existsSync(planningMdPath)) {
    const parsed = parseWorkflowMd(readFileSync(planningMdPath, "utf-8"), subs);
    if (parsed.frontMatter.model) model = opts.model ?? parsed.frontMatter.model;
    // The fixed output rule follows the repo body so the model always knows where to write.
    if (parsed.body.trim()) prompt = `${parsed.body}\n\n${PLANNING_OUTPUT_RULE}`;
  }
  prompt = withPlanningReadingRule(prompt);
  const skills = installPlanningSkills(opts.skillsRepo, opts.agentConfig);
  ({ prompt } = await withPlanningReferenceRepos(prompt, { referenceRepos: opts.referenceRepos, callbackUrl: opts.callbackUrl, workspaceDir: opts.workspaceDir }));
  if (configured) {
    const outcome = await invokeConfiguredPlanning({
      workspaceDir: opts.workspaceDir,
      prompt,
      configured,
      skills,
      spawnImpl: opts.spawnImpl,
      ownsLifecycle: !opts.prebuiltConfiguredRun && !opts.configured?.modelAuthClient,
    });
    const attribution = outcome.attribution ? { attribution: outcome.attribution } : {};
    if (!outcome.ok) {
      return { exitCode: 1, planningContext: "", planFound: false, diagnostics: outcome.reason, ...attribution };
    }
    return { exitCode: 0, planningContext: outcome.planningContext, planFound: true, diagnostics: "", ...attribution };
  }
  let policy: PlanningWritePolicy;
  try {
    policy = setupPlanningWritePolicy(opts.workspaceDir, skills);
  } catch {
    return {
      exitCode: 1,
      planningContext: "",
      planFound: false,
      diagnostics: "Planning write policy could not be set up; planning was not started",
    };
  }
  const args = [
    "--dangerously-skip-permissions",
    "--model",
    model,
    "--max-turns",
    "50",
    ...policy.args,
  ];
  const executor = opts.executor ?? defaultExecutor;
  let result: PlanningExecutorResult;
  try {
    result = await executor(prompt, args, opts.workspaceDir);
  } finally {
    policy.cleanup();
  }
  if (result.status !== 0) {
    return {
      exitCode: 1,
      planningContext: "",
      planFound: false,
      diagnostics: (result.stderr || result.stdout || "planning executor exited with non-zero status").slice(0, 2000),
    };
  }
  const planningContext = collectLocalPlanningContext(opts.workspaceDir);
  if (!planningContext.trim()) {
    return {
      exitCode: 1,
      planningContext: "",
      planFound: false,
      diagnostics: "Planning process exited successfully but produced no readable Markdown plan in ai-output/comments/",
    };
  }
  return { exitCode: 0, planningContext, planFound: true, diagnostics: "" };
}

const MAX_RECOVERED_CALLBACK_URL = 2048;

/**
 * For a rejected configured envelope only: recover the public `runnerCallbackUrl` so the failure can still be
 * reported. Nothing else is read from the unvalidated payload; a missing, oversized, non-HTTP(S) or
 * credential-bearing URL yields undefined and the rejection stays silent rather than echoing input.
 */
function recoverCallbackUrl(encoded: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(encoded, "base64").toString("utf-8"));
    const raw = (parsed as { runnerCallbackUrl?: unknown } | null)?.runnerCallbackUrl;
    if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_RECOVERED_CALLBACK_URL) return undefined;
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (url.username || url.password) return undefined;
    return raw;
  } catch {
    return undefined;
  }
}

export async function runPlanning(opts: RunPlanningOptions = {}): Promise<{
  exitCode: number;
  attribution?: InvocationAttributionV1;
  /** A served configured run's second call (AII-2478); absent for every other run and for a failed plan. */
  check?: import("./runner-service.js").RunnerPipeline;
}> {
  // A runner process reports one job; drop any invocations or SHAs a previous run in this process collected.
  resetJobAccounting();
  const workspaceDir = opts.workspaceDir ?? process.env.WORKSPACE_DIR ?? "/workspace";

  // Resolve issue fields + planning context + callback URL: prefer the envelope,
  // fall back to legacy env vars. The callback URL matters most here — GHA never
  // sets RUNNER_CALLBACK_URL as a plain env var, so without this the orchestrator
  // never learns the run finished and the issue gets stuck mid-planning.
  let envelopeIssue: { id: string; identifier: string; title: string; description: string } | undefined;
  let envelopePlanningContext: { parent?: string; siblings?: string; dependencies?: string; pastLessons?: string } | undefined;
  let envelopeCallbackUrl: string | undefined;
  let agentConfig: ResolvedAgentSnapshotV1 | undefined;
  let skillsRepo: string | undefined;
  let referenceRepos: ReferenceRepo[] | undefined;
  let ignoreRepoPromptFiles = false;
  let malformedConfiguredIntent = false;
  const rawConfig = process.env.AI_IMPLEMENT_RUN_CONFIG;
  if (rawConfig) {
    try {
      const cfg = decodeRunConfig(rawConfig, { quietModelSettings: true });
      envelopeIssue = cfg.issue;
      if (cfg.planningContext) envelopePlanningContext = cfg.planningContext;
      envelopeCallbackUrl = cfg.runnerCallbackUrl;
      agentConfig = cfg.agentConfig;
      skillsRepo = cfg.skillsRepo;
      referenceRepos = cfg.referenceRepos;
      ignoreRepoPromptFiles = cfg.repoPromptFiles === "ignore";
    } catch {
      // Malformed envelope: fall back to env vars without failing — unless it shows configured intent (an
      // `agentConfig` or a protected grant), which is authoritative and must never degrade to legacy execution.
      malformedConfiguredIntent = hasConfiguredIntent(rawConfig);
      if (malformedConfiguredIntent) envelopeCallbackUrl = recoverCallbackUrl(rawConfig);
    }
  }
  const callbackUrl = envelopeCallbackUrl ?? process.env.RUNNER_CALLBACK_URL?.trim() ?? null;
  // Every result posted after the clone carries its outcomes, so a repository that missed is reported on the ticket.
  let referenceRepoResults: ReferenceRepoResult[] = [];
  const report = async (params: Parameters<typeof postRunnerResult>[0]): Promise<void> => {
    if (opts.resultSink) await opts.resultSink(buildRunnerResultBody(params));
    else await postRunnerResult(params);
  };
  const failConfigured = async (
    failureReason: string,
    attribution?: InvocationAttributionV1,
    planningStudy?: PlanningStudyResult,
  ): Promise<{ exitCode: number; attribution?: InvocationAttributionV1 }> => {
    await report({
      phase: "planning",
      workspaceDir,
      outcome: "failure",
      failureReason,
      ...(attribution ? { attribution } : {}),
      ...(planningStudy ? { planningStudy } : {}),
      referenceRepoResults,
      callbackUrl,
      fetchImpl: opts.fetchImpl,
    });
    return { exitCode: 1 };
  };

  // Configured intent is judged before any legacy issue env lookup, prompt, policy or model work, so a malformed
  // or incomplete configured envelope reports a bounded failure instead of throwing on missing env.
  if (malformedConfiguredIntent) return failConfigured(INVALID_SNAPSHOT_REASON);
  let configured: ConfiguredRun | undefined;
  try {
    configured = await prepareConfiguredRun({
      env: process.env,
      snapshot: agentConfig,
      workspaceDir,
      options: opts.configured,
    });
  } catch (err) {
    return failConfigured(describeConfiguredFailure(err));
  }

  const subs: Record<string, string> = {
    ISSUE_ID: envelopeIssue?.id ?? requireEnv("ISSUE_ID"),
    ISSUE_IDENTIFIER: envelopeIssue?.identifier ?? requireEnv("ISSUE_IDENTIFIER"),
    ISSUE_TITLE: envelopeIssue?.title ?? requireEnv("ISSUE_TITLE"),
    ISSUE_DESCRIPTION: envelopeIssue?.description ?? requireEnv("ISSUE_DESCRIPTION"),
    PARENT: envelopePlanningContext?.parent ?? process.env.PARENT?.trim() ?? "None",
    SIBLINGS: envelopePlanningContext?.siblings ?? process.env.SIBLINGS?.trim() ?? "None",
    DEPENDENCIES: envelopePlanningContext?.dependencies ?? process.env.DEPENDENCIES?.trim() ?? "None",
  };
  let model = process.env.CLAUDE_MODEL || DEFAULT_MODEL;
  let prompt = buildDefaultPlanningPrompt(subs);
  const planningMdPath = join(workspaceDir, "PLANNING.md");
  if (existsSync(planningMdPath)) {
    if (ignoreRepoPromptFiles) {
      // The orchestrator asked the runner to ignore the repo prompt file; the built-in prompt and
      // model stand, and the operator can see why the file had no effect.
      console.log("[planning] run_config.repoPromptFiles=ignore: skipping the PLANNING.md prompt and model");
    } else {
      const parsed = parseWorkflowMd(readFileSync(planningMdPath, "utf-8"), subs);
      if (parsed.frontMatter.model) model = process.env.CLAUDE_MODEL || parsed.frontMatter.model;
      // The fixed output rule follows the repo body so the model always knows where to write.
      if (parsed.body.trim()) prompt = `${parsed.body}\n\n${PLANNING_OUTPUT_RULE}`;
    }
  }
  prompt = withPlanningReadingRule(prompt);
  const skills = installPlanningSkills(skillsRepo, agentConfig);
  ({ prompt, results: referenceRepoResults } = await withPlanningReferenceRepos(prompt, { referenceRepos, callbackUrl, workspaceDir, fetchImpl: opts.fetchImpl }));
  const pastLessons = typeof envelopePlanningContext?.pastLessons === "string" && envelopePlanningContext.pastLessons.trim()
    ? envelopePlanningContext.pastLessons
    : undefined;
  if (configured) {
    const referenceSection = referenceRepoResults.length > 0 ? buildReferenceReposSection(referenceRepoResults, "planning") : undefined;
    const outcome = await invokeConfiguredPlanning({
      workspaceDir,
      prompt,
      pastLessons,
      ...(opts.callTool
        ? {
            study: {
              callTool: opts.callTool,
              issue: {
                identifier: subs.ISSUE_IDENTIFIER,
                title: subs.ISSUE_TITLE,
                description: subs.ISSUE_DESCRIPTION,
                parent: subs.PARENT,
                siblings: subs.SIBLINGS,
                dependencies: subs.DEPENDENCIES,
              },
              referenceSection,
            },
          }
        : {}),
      configured,
      skills,
      spawnImpl: opts.spawnImpl,
      ownsLifecycle: true,
      serve: Boolean(opts.resultSink && opts.callTool),
    });
    if (!outcome.ok) return failConfigured(outcome.reason, outcome.attribution, outcome.planningStudy);
    await report({
      phase: "planning",
      workspaceDir,
      outcome: "success",
      ...(outcome.attribution ? { attribution: outcome.attribution } : {}),
      ...(outcome.planningStudy ? { planningStudy: outcome.planningStudy } : {}),
      referenceRepoResults,
      callbackUrl,
      fetchImpl: opts.fetchImpl,
    });
    const check = outcome.check;
    return {
      exitCode: 0,
      ...(outcome.attribution ? { attribution: outcome.attribution } : {}),
      ...(check && opts.resultSink
        ? {
            check: async (checkOptions: Pick<RunAutonomousOptions, "reporter" | "resultSink" | "callTool">) =>
              runPlanCheck({
                workspaceDir,
                executor: check.executor,
                callFields: check.callFields,
                issue: check.issue,
                referenceSection: check.referenceSection,
                designRule: PLANNING_DESIGN_RULE,
                turnLimit: check.turnLimit,
                ...(outcome.attribution ? { attribution: outcome.attribution } : {}),
                ...(outcome.planningStudy ? { planningStudy: outcome.planningStudy } : {}),
                resultSink: checkOptions.resultSink,
                callbackUrl,
                fetchImpl: opts.fetchImpl,
                referenceRepoResults,
                finish: check.finish,
              }),
          }
        : {}),
    };
  }
  let policy: PlanningWritePolicy;
  try {
    policy = setupPlanningWritePolicy(workspaceDir, skills);
  } catch {
    await report({
      phase: "planning",
      workspaceDir,
      outcome: "failure",
      failureReason: "Planning write policy could not be set up; planning was not started",
      referenceRepoResults,
      callbackUrl,
      fetchImpl: opts.fetchImpl,
    });
    return { exitCode: 1 };
  }
  const args = [
    "--dangerously-skip-permissions",
    "--model",
    model,
    "--max-turns",
    "50",
    ...policy.args,
  ];
  const executor = opts.executor ?? defaultExecutor;
  let result: PlanningExecutorResult;
  try {
    result = await executor(pastLessons ? `${prompt}\n\n${pastLessons}` : prompt, args, workspaceDir);
  } finally {
    policy.cleanup();
  }
  if (result.status !== 0) {
    await report({
      phase: "planning",
      workspaceDir,
      outcome: "failure",
      failureReason: (result.stderr || "planning run failed").slice(-4000),
      referenceRepoResults,
      callbackUrl,
      fetchImpl: opts.fetchImpl,
    });
    return { exitCode: 1 };
  }
  await report({
    phase: "planning",
    workspaceDir,
    outcome: "success",
    referenceRepoResults,
    callbackUrl,
    fetchImpl: opts.fetchImpl,
  });
  return { exitCode: 0 };
}

// The entrypoint passes no options: a configured envelope carries its own protected grant, which the shared
// `prepareConfiguredRun` validates and turns into the one runner-owned selected-credential client.
if (import.meta.url === `file://${process.argv[1]}`) {
  runPlanning()
    .then((r) => process.exit(r.exitCode))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
