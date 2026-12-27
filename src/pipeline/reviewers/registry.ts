import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveModuleImport, type ImportModuleOptions } from "../resolve-module.js";
import codeReviewReviewer from "./code-review.js";
import gapAnalysisReviewer from "./gap-analysis.js";
import integrationReviewReviewer from "./integration-review.js";
import reviewCheckReviewer from "./review-check.js";
export { BUILTIN_REVIEWER_VERDICT_SCHEMA, REVIEWER_VERDICT_SCHEMA } from "./schema.js";

export type ReviewerFindingSeverity = "blocking" | "medium" | "minor";

export interface ReviewerFinding {
  severity: ReviewerFindingSeverity;
  body: string;
  path?: string;
  line?: number;
}

export interface ReviewerVerdict {
  approved: boolean;
  findings: ReviewerFinding[];
  /** Short human-readable review summary. Informational only; findings[] remains the gating channel. */
  summary?: string;
  /**
   * Concrete checks the reviewer applied, with evidence and honest limits. Informational only,
   * except that a `failed` check with no finding becomes a blocking finding (a roll-up review
   * is exempt).
   */
  checks?: ReviewerCheck[];
}

export type ReviewerCheckResult = "passed" | "failed" | "not_verified" | "not_applicable";

export interface ReviewerCheck {
  check: string;
  result: ReviewerCheckResult;
  evidence: string;
}

/**
 * JSON-schema-shaped descriptor for the object a reviewer must return. Passed
 * as the `jsonSchema` option to the LLM invocation; the step validates the
 * response against it.
 */
export type ReviewerOutputSchema = Record<string, unknown>;

/** Everything a reviewer needs to build its prompt for one review pass. */
export interface ReviewerPromptInput {
  issueIdentifier: string;
  issueTitle: string;
  issueDescription: string;
  /** True for a grouping parent's own closing-work run. */
  groupingParent?: boolean;
  prNumber: string;
  diff: string;
  /** Formatted findings from previous passes, for follow-up review context. */
  previousFindings: string;
  /**
   * Formatted findings already emitted earlier in the *current* pass by the other selected
   * reviewers, each labelled with its severity. Distinct from `previousFindings`, which holds
   * earlier-pass history. Only a reviewer that checks the other reviewers' work reads it.
   */
  currentFindings?: string;
  /** JSON-encoded PR comments from trusted people, or undefined when none were read. */
  humanComments?: string;
  /** Guarded past lessons for context only, not acceptance criteria. */
  pastLessons?: string;
  /**
   * Callers and readers of the names the diff changes. Code builds it from `git grep`, and it is
   * empty when the diff declares no names. It is PR-branch text, so a prompt must guard it.
   */
  callerTrace?: string;
}

/**
 * A reviewer supplies what differs between reviewers; the post-push-review
 * step keeps ownership of invocation, retry, verdict parsing, the findings
 * ledger, and reporting (ADR 021).
 *
 * Deliberately has no `gates` field: gating a merge is a project setting on
 * the mapping, not something a reviewer definition can grant itself.
 */
export interface ReviewerDefinition {
  /** Stable id. Matches the id in a project's reviewer selection. */
  id: string;
  /** Builds the reviewer's prompt for one review pass. */
  buildPrompt(input: ReviewerPromptInput): string;
  /** JSON shape the reviewer must return. The step validates against it. */
  outputSchema: ReviewerOutputSchema;
  /** Model override for this reviewer. Undefined uses the run's review model. */
  model?: string;
  /** Turn cap for this reviewer. Undefined uses retryPolicy.reviewMaxTurns. */
  maxTurns?: number;
  /**
   * Requests the stage's other marked A/B row for this reviewer's invocation, so a second
   * model checks the review. When no usable marked row exists, the call uses the stage's
   * normal account and model.
   */
  otherRow?: true;
}

// Three levels up from src/pipeline/reviewers/ reaches the package root where image-baked custom/ lives.
// In the compiled runner this lands on /app, so reviewer code never resolves through process.cwd().
const TRUSTED_REVIEWER_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..");

/** Built-in reviewers, keyed by stable reviewer id. */
const BUILT_IN_REVIEWERS: Record<string, ReviewerDefinition> = {
  [gapAnalysisReviewer.id]: gapAnalysisReviewer,
  [codeReviewReviewer.id]: codeReviewReviewer,
  [integrationReviewReviewer.id]: integrationReviewReviewer,
  [reviewCheckReviewer.id]: reviewCheckReviewer,
};

export interface ResolveReviewerOptions extends ImportModuleOptions {
  /** Injectable built-in registry for testing. Defaults to the module's built-in registry. */
  builtins?: Record<string, ReviewerDefinition>;
  /** Suppresses the missing-id warning for callers that aggregate and report unresolved ids themselves. */
  quietMissing?: boolean;
}

/**
 * Resolves a reviewer by id: a `custom/reviewers/<id>.ts` (or .js/.mjs)
 * default export takes precedence over the built-in of the same id,
 * mirroring createDefaultRunner's step resolution exactly — same
 * resolveModuleImport, same two custom roots, same extension order.
 *
 * A custom module that exists but has no default export is not an override:
 * resolveModuleImport already warns and treats it as absent, so this falls
 * back to the built-in rather than dropping the reviewer silently.
 *
 * Returns undefined for an id with no built-in and no custom override,
 * logging once so a caller does not need to.
 */
export async function resolveReviewer(
  id: string,
  options?: ResolveReviewerOptions,
): Promise<ReviewerDefinition | undefined> {
  const custom = await resolveModuleImport<ReviewerDefinition>(`reviewers/${id}`, options);
  const builtins = options?.builtins ?? BUILT_IN_REVIEWERS;
  const builtin = Object.hasOwn(builtins, id) ? builtins[id] : undefined;
  const resolved = custom ?? builtin;
  if (!resolved) {
    if (!options?.quietMissing) {
      console.warn(`resolveReviewer: no reviewer registered for id "${id}"`);
    }
    return undefined;
  }
  return resolved;
}

function isTrustedReviewerPathId(id: string): boolean {
  return id.length > 0 && id !== "." && id !== ".." && !id.includes("/") && !id.includes("\\");
}

export type ResolveTrustedReviewerOptions = Omit<ResolveReviewerOptions, "customRoot" | "bakedRoot"> & {
  /** Injectable trusted package root for tests. Defaults to the image/package root derived from import.meta.url. */
  trustedRoot?: string;
};

/** Returns the package root used for trusted image-baked reviewer modules. */
export function trustedReviewerRoot(): string {
  return TRUSTED_REVIEWER_ROOT;
}

/**
 * Resolves selected reviewer code only from the trusted runner package root.
 * Unlike resolveReviewer(), this never defaults through process.cwd() or
 * AI_IMPLEMENT_CUSTOM_ROOT, so a checked-out repository cannot supply executable
 * reviewer code that then gates its own merge.
 */
export async function resolveTrustedReviewer(
  id: string,
  options?: ResolveTrustedReviewerOptions,
): Promise<ReviewerDefinition | undefined> {
  if (!isTrustedReviewerPathId(id)) {
    if (!options?.quietMissing) {
      console.warn(`resolveTrustedReviewer: invalid reviewer id path segment "${id}"`);
    }
    return undefined;
  }
  const trustedRoot = options?.trustedRoot ?? TRUSTED_REVIEWER_ROOT;
  const { trustedRoot: _trustedRoot, ...resolverOptions } = options ?? {};
  void _trustedRoot;
  return resolveReviewer(id, {
    ...resolverOptions,
    customRoot: trustedRoot,
    bakedRoot: trustedRoot,
  });
}
