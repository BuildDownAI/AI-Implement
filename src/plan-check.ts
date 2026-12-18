/**
 * The plan check (AII-2478): one call after a successful plan of a served, configured planning run, made by
 * the other A/B row's model when there is one, which reads the plan against the issue and the code and
 * corrects the plan files directly.
 *
 * The check is not a second planner. It keeps the planner's files as the plan when it writes nothing, and it
 * never loses a plan: a call that throws, fails, removes or empties a planner file, or breaks a machine block
 * that was readable before is undone, and the planner's files are posted with one warning line.
 *
 * This module deliberately imports nothing from `src/run-planning.ts`: `run-planning.ts` builds the executor,
 * the write guard and the configured run, and passes the executor here, so the dependency runs one way.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { InvocationAttributionV1, InvokeParams, LLMResult } from "./pipeline/types.js";
import type { RunnerResultBody } from "./runner-callback.js";
import type { ReferenceRepoResult } from "./reference-repos.js";
import type { PlanningStudyIssue, PlanningStudyResult } from "./planning-study.js";
import { buildIssueContext } from "./planning-study.js";
import { parsePlanningBlock } from "./planning-block.js";
import { buildRunnerResultBody } from "./runner-result.js";

const INTRO =
  "You check and correct a plan before the build starts. Use Read, Glob and Grep to look at the code, and Write to change the plan files. Do not change any other file.";

const LIMIT =
  "**The limit of the work.** Do not widen the goal of the issue. Do not add work that a sibling or a dependency covers. A path or a symbol that the plan creates, or that a dependency delivers, does not have to exist yet.";

const TASK = `**Your task.** Another agent wrote the plan in \`ai-output/comments/\`, and a coding agent will build from it. Read the plan, check it against the issue and the code, and correct it in the same files.

1. **The main idea first.** Find the cause and each path to it in the code yourself, and compare them with the plan. When the plan does not remove the cause on each path, correct its main idea and all text that depends on it.
2. **Then each requirement of the issue.** The plan covers each one, and it adds no requirement that the issue does not have.
3. **Then the details of the plan.** Each named path, symbol, key and quoted text exists. Each caller, each test that checks a changed value exactly and each doc that describes it is in the plan's file list, or the plan says why it does not change. Each claim can be checked from the diff or by a command, and no claim contradicts another one. The plan follows the repository's own rules, for example its \`CLAUDE.md\`.`;

const FAULT =
  "**What a fault is.** Something that makes the result wrong, impossible to build, or certain to fail CI or review, even when the implementer does good work. A plan with no fault is normal: then write no file.";

const PROVE =
  '**Prove what you write.** Confirm each new statement, and each new "do" or "do not", in the code. When you cannot prove it, write it as an open question with what to check, and not as an instruction. The same holds for the behavior of a library, a framework or another service: it is proved only by its source, its docs, or code in this repository that already uses it in that way.';

const KEEP_WAY =
  "**Keep the plan's way.** When the plan's way can work, keep it and correct only what is wrong in it. Replace it or forbid it only when the code proves that it cannot reach the goal. An unknown detail of the plan's way is an open question, and no reason to remove it.";

const NO_SIDE = "**No side notes.** Write only what the coding agent needs.";

const CORRECTION = "A correction removes or changes something before it adds something.";

const OUTPUT =
  '**The output rules.** Keep the file names, the headers and the machine block. Keep text that is correct. Update `files` when the file list changes. Add one line for each correction under the heading "Plan check" at the end of the risks file.';

export interface PlanCheckPromptInput {
  issue: PlanningStudyIssue;
  /** The planner prompt's reference repositories section, when it had one. */
  referenceSection?: string;
  /** The planner's design rule; passed by `run-planning.ts` because importing it there would make a cycle. */
  designRule: string;
}

/** The tested check prompt, word for word; the issue block is the study's own, with its data note. */
export function buildPlanCheckPrompt(input: PlanCheckPromptInput): string {
  const parts = [INTRO, buildIssueContext(input.issue)];
  if (input.referenceSection) parts.push(input.referenceSection);
  parts.push(LIMIT, TASK, FAULT, PROVE, KEEP_WAY, NO_SIDE, input.designRule, CORRECTION, OUTPUT);
  return parts.join("\n\n");
}

/** The planner's call fields the check reuses: its model and time limit, and the same stage labels. */
export interface PlanCheckCallFields {
  model: string;
  invocationTimeoutMs?: number;
  agentStage: "planning";
  stage: "plan";
}

export interface PlanCheckInput extends PlanCheckPromptInput {
  workspaceDir: string;
  /** The planning call's executor: the same account checkout, write guard and configured run. */
  executor: { invoke(params: InvokeParams): Promise<LLMResult> };
  callFields: PlanCheckCallFields;
  /** The check's turn limit, `configured.turnLimit("planning") ?? 50`; the executor removes it for Codex. */
  turnLimit: number;
  /** The plan's attribution and study record stay the result's. */
  attribution?: InvocationAttributionV1;
  planningStudy?: PlanningStudyResult;
  /** The check invocation's result sink; the corrected plan is delivered here, not to the plan's sink. */
  resultSink?: (body: RunnerResultBody) => void | Promise<void>;
  callbackUrl?: string | null;
  fetchImpl?: typeof fetch;
  referenceRepoResults?: ReferenceRepoResult[];
  /** Removes the write guard and finishes the configured run with `completed`; called once, at the end. */
  finish: () => void | Promise<void>;
}

interface CommentFile {
  content: string;
  /** True when the planner's file held a readable machine block before the check. */
  parsed: boolean;
}

function commentsDir(workspaceDir: string): string {
  return join(workspaceDir, "ai-output", "comments");
}

/** Every Markdown file of the plan, with its exact content and whether its machine block was readable. */
function snapshotComments(dir: string): Map<string, CommentFile> {
  const kept = new Map<string, CommentFile>();
  let names: string[];
  try {
    if (!existsSync(dir)) return kept;
    names = readdirSync(dir).filter((n) => n.endsWith(".md"));
  } catch {
    return kept;
  }
  for (const name of names) {
    try {
      const content = readFileSync(join(dir, name), "utf-8");
      kept.set(name, { content, parsed: parsePlanningBlock(content) !== null });
    } catch {
      // A file that cannot be read cannot be restored; leave it out so it is removed as a stray.
    }
  }
  return kept;
}

/** Why the check did not leave a valid plan, or `undefined` when every planner file is still a plan. */
function checkFailure(dir: string, kept: Map<string, CommentFile>): string | undefined {
  for (const [name, file] of kept) {
    let content: string;
    try {
      content = readFileSync(join(dir, name), "utf-8");
    } catch {
      return `the check removed ${name}`;
    }
    if (content.trim() === "") return `the check emptied ${name}`;
    if (file.parsed && parsePlanningBlock(content) === null) return `the check broke the machine block in ${name}`;
  }
  return undefined;
}

/** Puts the planner's exact files back; a file that cannot be rewritten stays as the check left it. */
function restoreComments(dir: string, kept: Map<string, CommentFile>): void {
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    return;
  }
  for (const [name, file] of kept) {
    try {
      writeFileSync(join(dir, name), file.content);
    } catch {
      // The warning line already says the check failed; one more line adds nothing.
    }
  }
}

/** True when the check changed any planner file; new files never count, they are removed instead. */
function commentsChanged(dir: string, kept: Map<string, CommentFile>): boolean {
  for (const [name, file] of kept) {
    try {
      if (readFileSync(join(dir, name), "utf-8") !== file.content) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/** Removes every Markdown file the planner did not write, because each file is posted as a comment. */
function removeStrayComments(dir: string, kept: Map<string, CommentFile>): void {
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".md"));
  } catch {
    return;
  }
  for (const name of names) {
    if (kept.has(name)) continue;
    try {
      rmSync(join(dir, name), { force: true });
    } catch (err) {
      console.warn(`[plan-check] could not remove ${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * The planner's files as comment bodies, in the order the result collector sorts them. Used when a failed
 * check's restoration cannot put a file back on disk: the delivered result still carries the original plan.
 */
function keptComments(kept: Map<string, CommentFile>): Array<{ body: string }> {
  return [...kept.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, file]) => ({ body: file.content }));
}

/** The model the call actually used: its result or thrown attribution, else the planner's model. */
function modelOf(result: LLMResult | undefined, err: unknown, fallback: string): string {
  const fromResult = result?.attribution ?? result?.telemetry?.attribution;
  const e = err as { attribution?: InvocationAttributionV1; telemetry?: { attribution?: InvocationAttributionV1 } } | null;
  const fromError = e?.attribution ?? e?.telemetry?.attribution;
  return fromResult?.model || fromError?.model || fallback;
}

/**
 * One check call over the plan in `ai-output/comments/`. Never throws out of the call's own failure: a failed
 * check restores the planner's files, warns once, and still delivers a successful planning result, so the
 * plan is never lost. The finish (guard removal and `configured.finish("completed")`) runs once at the end.
 */
export async function runPlanCheck(input: PlanCheckInput): Promise<{ exitCode: number }> {
  const dir = commentsDir(input.workspaceDir);
  const kept = snapshotComments(dir);

  let result: LLMResult | undefined;
  let thrown: unknown;
  let failure: string | undefined;
  try {
    result = await input.executor.invoke({
      ...input.callFields,
      prompt: buildPlanCheckPrompt(input),
      callKind: "plan-check",
      otherRow: true,
      effort: "high",
      maxTurns: input.turnLimit,
    });
  } catch (err) {
    thrown = err;
    failure = `the check call failed: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (!failure && result && (result.exitCode !== 0 || result.failure)) {
    const code = result.failure?.code ? `, ${result.failure.code}` : "";
    failure = `the check call failed (exit ${result.exitCode}${code})`;
  }
  if (!failure) failure = checkFailure(dir, kept);

  if (failure) {
    restoreComments(dir, kept);
    console.warn(`[plan-check] keeping the planner's plan: ${failure}`);
  }
  const changed = failure ? false : commentsChanged(dir, kept);
  removeStrayComments(dir, kept);
  console.log(`[plan-check] model=${modelOf(result, thrown, input.callFields.model)} changed=${failure ? "failed" : changed ? "yes" : "no"}`);

  try {
    if (input.resultSink) {
      await input.resultSink(
        buildRunnerResultBody({
          phase: "planning",
          workspaceDir: input.workspaceDir,
          outcome: "success",
          // A failed check restores the files, but restoration can itself fail (a planner path may now be a
          // directory). Send the in-memory snapshot then, so a damaged filesystem cannot drop the plan.
          ...(failure ? { comments: keptComments(kept) } : {}),
          ...(input.attribution ? { attribution: input.attribution } : {}),
          ...(input.planningStudy ? { planningStudy: input.planningStudy } : {}),
          ...(input.referenceRepoResults ? { referenceRepoResults: input.referenceRepoResults } : {}),
          callbackUrl: input.callbackUrl,
          fetchImpl: input.fetchImpl,
        }),
      );
    }
  } finally {
    await input.finish();
  }
  return { exitCode: 0 };
}
