import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { InvocationAttributionV1 } from "./types.js";

/**
 * Appended to an implement pass that has reviewer feedback or a verify failure, and to the
 * post-push fix prompt. A pass with nothing to fix has no lesson, so a first pass gets no block.
 * The agent writes into `ai-output/`, which the pipeline excludes from the commit.
 */
export const RUN_LEARNINGS_INSTRUCTION = `## Lesson for the knowledge graph

Append 1 to 3 bullets to \`ai-output/lesson.md\`: what was wrong, and the rule that prevents it next time. Write only those bullets; do not repeat the whole run summary.`;

const LESSON_FILE = ["ai-output", "lesson.md"] as const;
const COMMENT_DIR = ["ai-output", "comments"] as const;
const COMMENT_FILE = "85-run-learnings.md";
const FIRST_LINE = "# ai-implement-run-build-down-learnings";
/** A lesson is a hint for later runs, not a report: a long comment only adds noise to KG search. */
export const MAX_LESSON_CHARS = 2_000;
/** The agent mention starts a run from a PR comment; it must not travel into a lesson. */
const AGENT_MENTION = "/ai-implement";

/** The `StatsPass` fields the lesson events are read from. */
export interface RunLearningsPass {
  iteration: number;
  reviewApproved?: boolean | null;
  verifyExitCode?: number;
}

export interface RunLearnings {
  issueIdentifier: string;
  /** The run's final invocation attribution; absent on legacy runs. */
  attribution?: InvocationAttributionV1;
  passes?: readonly RunLearningsPass[];
  /** True when the post-push review step ran a fix pass. */
  postPushReviewFixPassRan?: boolean;
}

/** One event per review rejection, non-zero verify exit, and post-push fix pass. */
export function runLearningEvents(input: RunLearnings): string[] {
  const events: string[] = [];
  for (const pass of input.passes ?? []) {
    if (pass.reviewApproved === false) events.push(`review rejected pass ${pass.iteration}`);
    if (typeof pass.verifyExitCode === "number" && pass.verifyExitCode !== 0) {
      events.push(`verify failed pass ${pass.iteration}`);
    }
  }
  if (input.postPushReviewFixPassRan === true) events.push("post-push review fix");
  return events;
}

/**
 * Drop every whole line that names the agent mention, then cap the result. Filtering first means
 * a truncated tail can never contain the mention, and a lesson that was only a mention disappears.
 */
export function sanitizeLesson(raw: string): string | undefined {
  const kept = raw.split(/\r?\n/).filter((line) => !line.includes(AGENT_MENTION));
  const text = kept.join("\n").trim();
  if (!text) return undefined;
  return text.slice(0, MAX_LESSON_CHARS);
}

export function formatRunLearnings(input: RunLearnings, lesson: string): string {
  const events = runLearningEvents(input);
  const harness = input.attribution?.agent ?? "unavailable";
  const model = input.attribution?.model ?? "unavailable";
  return [
    FIRST_LINE,
    "",
    `**Run:** ${input.issueIdentifier} · ${harness} · ${model}`,
    `**Events:** ${events.length > 0 ? events.join(", ") : "none"}`,
    "",
    "## Lessons",
    lesson,
  ].join("\n");
}

/**
 * Best-effort: a lesson is extra and must never change the run result. A missing lesson file, or
 * one that is empty after filtering, posts nothing — a comment with only events adds no value.
 * Written where collectRunnerComments() picks it up for the ticket callback.
 */
export function writeRunLearnings(workspaceDir: string, input: RunLearnings): void {
  try {
    let raw: string;
    try {
      raw = readFileSync(join(workspaceDir, ...LESSON_FILE), "utf-8");
    } catch (err) {
      // A run with nothing unusual has no lesson file; that is the expected case, not a warning.
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        console.warn(`[run-learnings] read failed (non-fatal): ${String(err)}`);
      }
      return;
    }
    const lesson = sanitizeLesson(raw);
    if (!lesson) return;
    const dir = join(workspaceDir, ...COMMENT_DIR);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, COMMENT_FILE), formatRunLearnings(input, lesson), "utf-8");
  } catch (err) {
    console.warn(`[run-learnings] write failed (non-fatal): ${String(err)}`);
  }
}
