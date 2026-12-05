import { AI_IMPLEMENT_INLINE_FINDING_TRAILER } from "./review-inline-comments.js";
import { classifyClaudeInlineMarker, isTrustedReviewAuthor, resolveReviewProcess, type ReviewProcessDefinition } from "../review-process.js";

export type ReviewLedgerSource =
  | "claude-review-summary"
  | "github-review"
  | "github-review-thread"
  | "ai-implement-internal"
  | "review-contract";

export type ReviewLedgerSeverity = "blocking" | "medium" | "minor";

export type ReviewFindingsVerdict = "approve" | "changes_requested" | "incomplete";

/**
 * Minor findings are always advisory. Blocking always gates; medium retains
 * verdict-dependent gating. Missing/incomplete reviews are checked independently.
 */
export function reviewContractFindingGates(
  finding: Pick<ReviewLedgerFinding, "severity">,
  verdict: ReviewFindingsVerdict | undefined,
): boolean {
  return finding.severity !== "minor" && (finding.severity === "blocking" || verdict !== "approve");
}

export const AI_IMPLEMENT_NATIVE_REVIEW_MARKER = "<!-- ai-implement native-review -->";

export interface ReviewLedgerFinding {
  source: ReviewLedgerSource;
  severity: ReviewLedgerSeverity;
  body: string;
  path?: string;
  line?: number;
  url?: string;
  /** Internal reviewer id when source is ai-implement-internal. */
  reviewerId?: string;
  /** Host-assigned provenance for config-backed internal reviewers. */
  reviewerProvenance?: "trusted" | "branch";
}

export interface GhResult {
  stdout: string;
  stderr?: string;
  exitCode: number;
}

export type GhSpawn = (args: string[]) => GhResult;

export interface ExternalReviewFindingsResult {
  findings: ReviewLedgerFinding[];
  findingsUnavailable: boolean;
  verdict?: ReviewFindingsVerdict;
  verdictSource?: ReviewLedgerSource;
  selectedComment?: { id: string | number; kind: string };
  reviewPending?: boolean;
}

export interface ReviewLedgerOptions {
  process: ReviewProcessDefinition;
  extraAuthors: readonly string[];
  /** When set, a review thread whose latest comment was written on another commit is not a finding. */
  headSha?: string;
  /** Require top-level comments created since the single review check on the resolved head started. */
  requireCurrentReview?: boolean;
  reviewWindow?: { startedAt: string; completedAt: string };
  /** A successful `issues/{pr}/comments` read the caller already made; when set, the readers reuse it instead of fetching again. */
  issueComments?: GhResult;
  /** The login the run posts with. When set, a thread this login started with the inline-finding trailer is not an external finding. */
  ownLogin?: string;
}

const DEFAULT_REVIEW_LEDGER_OPTIONS: ReviewLedgerOptions = { process: resolveReviewProcess(null), extraAuthors: [] };

const GITHUB_ACTIONS_REVIEW_AUTHOR = "github-actions";

export function collectExternalReviewFindingsFromGh(
  ghSpawn: GhSpawn,
  prNumber: string,
  options: ReviewLedgerOptions = DEFAULT_REVIEW_LEDGER_OPTIONS,
): ExternalReviewFindingsResult {
  const findings: ReviewLedgerFinding[] = [];
  const out: Omit<ExternalReviewFindingsResult, "findings"> = { findingsUnavailable: false };

  // A reviewer's latest formal verdict is authoritative: only reviewers currently in
  // CHANGES_REQUESTED state contribute blocking inline threads. Leftover nit threads from
  // a reviewer who has since approved (or only commented) are surfaced as non-blocking context.
  const blockingReviewerLogins = collectChangesRequestedReviews(ghSpawn, prNumber, findings);
  collectClaudeIssueComments(ghSpawn, prNumber, findings, out, options);
  collectUnresolvedReviewThreads(ghSpawn, prNumber, findings, blockingReviewerLogins, options);

  return {
    findings: dedupeReviewFindings(findings),
    findingsUnavailable: out.findingsUnavailable,
    ...(out.reviewPending ? { reviewPending: true } : {}),
    ...(out.selectedComment ? { selectedComment: out.selectedComment } : {}),
    ...(out.verdict !== undefined ? { verdict: out.verdict } : {}),
    ...(out.verdictSource !== undefined ? { verdictSource: out.verdictSource } : {}),
  };
}

/** Normalizes a GitHub login so REST (`claude[bot]`) and GraphQL (`claude`) forms compare equal. */
function normalizeReviewerLogin(login: string): string {
  return login.trim().toLowerCase().replace(/\[bot\]$/, "");
}

function parseVerdictItem(item: unknown): { body: string; path?: string; line?: number } | null {
  if (typeof item === "string") {
    const body = item.trim();
    return body ? { body } : null;
  }
  if (!isRecord(item)) return null;
  const body = typeof item.body === "string" ? item.body.trim() : "";
  if (!body) return null;
  const path = typeof item.path === "string" && item.path ? item.path : undefined;
  const line = typeof item.line === "number" ? item.line : undefined;
  return { body, ...(path ? { path } : {}), ...(line !== undefined ? { line } : {}) };
}

export interface ReviewFindingsBlockResult {
  findings: ReviewLedgerFinding[];
  verdict?: ReviewFindingsVerdict;
  findingsUnavailable: boolean;
}

const REVIEW_FINDINGS_SCHEMA = "review-findings/v1";
// The closing fence must stand alone on its own line (only whitespace before/after the
// backticks). A lazy match to the *first* ``` anywhere would truncate the JSON early when a
// finding's `body` legitimately contains an inline triple-backtick snippet (e.g. `` "Use:\n```js\nfoo()\n```" ``)
// -- that inner sequence never starts a line by itself, so this pattern skips past it.
const REVIEW_FINDINGS_FENCE_RE = /^[ \t]*```json[ \t]+review-findings[ \t]*\r?\n([\s\S]*?)^[ \t]*```[ \t]*(?=\r?\n|$)/gm;
const REVIEW_FINDINGS_OPENING_FENCE_RE = /^[ \t]*```json[ \t]+review-findings[ \t]*(?:\r?\n|$)/gm;

const REVIEW_FINDINGS_VERDICTS = new Set(["approve", "changes_requested", "incomplete"]);

function isReviewFindingsVerdict(value: unknown): value is ReviewFindingsVerdict {
  return typeof value === "string" && REVIEW_FINDINGS_VERDICTS.has(value);
}

function parseReviewFindingsBlockItem(item: unknown): ReviewLedgerFinding | null {
  if (!isRecord(item)) return null;
  if (item.severity !== "blocking" && item.severity !== "minor") return null;
  const body = typeof item.body === "string" ? item.body.trim() : "";
  if (!body) return null;
  if (item.path !== undefined && typeof item.path !== "string") return null;
  if (item.line !== undefined && typeof item.line !== "number") return null;
  return {
    source: "review-contract",
    severity: item.severity,
    body,
    ...(typeof item.path === "string" && item.path ? { path: item.path } : {}),
    ...(typeof item.line === "number" ? { line: item.line } : {}),
  };
}

const INCOMPLETE_REVIEW_FINDINGS_RESULT: ReviewFindingsBlockResult = {
  findings: [],
  verdict: "incomplete",
  findingsUnavailable: true,
};

/** Parses one already-extracted fenced block body. Any schema violation rejects the whole block. */
function parseReviewFindingsBlockJson(candidate: string, url?: string): ReviewFindingsBlockResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return INCOMPLETE_REVIEW_FINDINGS_RESULT;
  }
  if (!isRecord(parsed)) return INCOMPLETE_REVIEW_FINDINGS_RESULT;

  if (parsed.schema !== REVIEW_FINDINGS_SCHEMA) {
    if (typeof parsed.schema === "string" && parsed.schema) {
      console.warn(`[review-ledger] Rejected review-findings block with unsupported schema "${parsed.schema}"`);
    }
    return INCOMPLETE_REVIEW_FINDINGS_RESULT;
  }

  if (!isReviewFindingsVerdict(parsed.verdict)) return INCOMPLETE_REVIEW_FINDINGS_RESULT;

  const rawFindings = parsed.findings;
  if (rawFindings !== undefined && !Array.isArray(rawFindings)) return INCOMPLETE_REVIEW_FINDINGS_RESULT;

  const findings: ReviewLedgerFinding[] = [];
  for (const item of Array.isArray(rawFindings) ? rawFindings : []) {
    const finding = parseReviewFindingsBlockItem(item);
    if (!finding) return INCOMPLETE_REVIEW_FINDINGS_RESULT;
    findings.push({ ...finding, ...(url ? { url } : {}) });
  }

  return { findings, verdict: parsed.verdict, findingsUnavailable: false };
}

let legacyVerdictMarkerDeprecationLogged = false;

/**
 * Extracts findings from a `<!-- claude-review-verdict {...} -->` marker embedded in a
 * comment body. This delimiter is stripped by anthropics/claude-code-action's own
 * sanitizer before the comment is ever created, so it is kept only for one release to
 * avoid silently dropping a reviewer mid-migration. Returns null when the marker is
 * absent or the JSON is malformed (caller should fall back to heading-based extraction).
 */
function extractLegacyVerdictMarkerFindings(body: string, url?: string): ReviewFindingsBlockResult | null {
  const markerPrefix = "<!-- claude-review-verdict ";
  const markerSuffix = " -->";
  const startIdx = body.indexOf(markerPrefix);
  if (startIdx === -1) return null;

  if (!legacyVerdictMarkerDeprecationLogged) {
    legacyVerdictMarkerDeprecationLogged = true;
    console.warn(
      "[review-ledger] Comment uses the deprecated <!-- claude-review-verdict --> HTML marker; " +
        "it is stripped by the reviewer action's own sanitizer and will stop being read. " +
        "Migrate to a fenced ```json review-findings block.",
    );
  }

  const jsonStart = startIdx + markerPrefix.length;
  let parsed: unknown;
  let endIdx = body.indexOf(markerSuffix, jsonStart);
  while (endIdx !== -1) {
    const candidate = body.slice(jsonStart, endIdx).trim();
    try {
      parsed = JSON.parse(candidate);
      break;
    } catch {
      endIdx = body.indexOf(markerSuffix, endIdx + markerSuffix.length);
    }
  }
  if (endIdx === -1) {
    console.warn("[review-ledger] Malformed JSON in claude-review-verdict marker; treating comment as no verdict");
    return null;
  }
  if (!isRecord(parsed)) return null;
  const findings: ReviewLedgerFinding[] = [];
  if (Array.isArray(parsed.blocking)) {
    for (const item of parsed.blocking) {
      const v = parseVerdictItem(item);
      if (!v) continue;
      findings.push({
        source: "claude-review-summary",
        severity: "blocking",
        body: v.body,
        ...(v.path ? { path: v.path } : {}),
        ...(typeof v.line === "number" ? { line: v.line } : {}),
        ...(url ? { url } : {}),
      });
    }
  }
  if (Array.isArray(parsed.minor)) {
    for (const item of parsed.minor) {
      const v = parseVerdictItem(item);
      if (!v) continue;
      findings.push({
        source: "claude-review-summary",
        severity: "minor",
        body: v.body,
        ...(v.path ? { path: v.path } : {}),
        ...(typeof v.line === "number" ? { line: v.line } : {}),
        ...(url ? { url } : {}),
      });
    }
  }
  return { findings, findingsUnavailable: false };
}

/**
 * Extracts the machine-readable review-findings contract from a comment body: a fenced
 * ` ```json review-findings ` code block, which survives the reviewer action's HTML-comment
 * stripping (unlike the predecessor marker below). Precedence and early-return shape mirror
 * the pattern this replaces: null means "no contract present, caller falls back to prose
 * extraction"; a non-null result — even with empty findings — means the caller must stop,
 * because a present-but-broken block is a broken reviewer, not a prose one.
 *
 * When more than one block appears in a single comment, the last one wins.
 */
export function extractReviewFindingsBlock(body: string, url?: string): ReviewFindingsBlockResult | null {
  const fenceMatches = [...body.matchAll(REVIEW_FINDINGS_FENCE_RE)];
  const openingFenceMatches = [...body.matchAll(REVIEW_FINDINGS_OPENING_FENCE_RE)];

  if (openingFenceMatches.length > 0) {
    const lastOpeningMatch = openingFenceMatches[openingFenceMatches.length - 1];
    const lastCompleteMatch = fenceMatches[fenceMatches.length - 1];
    if (!lastCompleteMatch || lastOpeningMatch.index !== lastCompleteMatch.index) {
      return INCOMPLETE_REVIEW_FINDINGS_RESULT;
    }
  }

  if (fenceMatches.length > 0) {
    const lastMatch = fenceMatches[fenceMatches.length - 1];
    return parseReviewFindingsBlockJson(lastMatch[1].trim(), url);
  }

  return extractLegacyVerdictMarkerFindings(body, url);
}

export function extractClaudeSummaryFindings(body: string, url?: string): ReviewLedgerFinding[] {
  return extractClaudeSummaryResult(body, url).findings;
}

function extractClaudeSummaryResult(body: string, url?: string): ExternalReviewFindingsResult {
  let recognizedSection = false;
  const items: string[] = [];
  let inBlockingSection = false;
  let currentItem: string | undefined;
  let currentItemAllowsUnindentedContinuation = false;

  const flushCurrentItem = () => {
    if (!currentItem) return;

    const normalizedBody = normalizeText(currentItem);
    if (normalizedBody) {
      items.push(normalizedBody);
    }

    currentItem = undefined;
    currentItemAllowsUnindentedContinuation = false;
  };

  for (const line of body.split(/\r?\n/)) {
    if (!line.trim()) {
      if (currentItemAllowsUnindentedContinuation) flushCurrentItem();
      continue;
    }

    const heading = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/);
    if (heading) {
      flushCurrentItem();
      inBlockingSection = isClaudeBlockingHeading(heading[1]);
      // A review title alone is insufficient. Recognize the summary parser's
      // finding sections, marker sections (including pre-existing), and approvals.
      if (inBlockingSection
        || classifyClaudeFindingHeading(heading[1]) !== null
        || /^[\s*_]*[🔴🟡🟣]/u.test(heading[1])
        || /\b(?:approved|complete)\b/i.test(normalizeText(heading[1]))) {
        recognizedSection = true;
      }
      continue;
    }

    if (!inBlockingSection) continue;

    const bullet = line.match(/^\s*(?:[-*+]|\d+[\.)])\s+(.+)$/);
    if (bullet) {
      flushCurrentItem();
      currentItem = bullet[1];
      currentItemAllowsUnindentedContinuation = false;
      continue;
    }

    const boldNumbered = line.match(/^\s*\*\*\s*\d+[\.)]\s+(.+?)\s*\*\*\s*$/);
    if (boldNumbered) {
      flushCurrentItem();
      currentItem = boldNumbered[1];
      currentItemAllowsUnindentedContinuation = true;
      continue;
    }

    const continuation = line.match(/^\s{2,}(\S.*)$/) ??
      (currentItemAllowsUnindentedContinuation ? line.match(/^\s{0,3}(\S.*)$/) : null);
    if (continuation && currentItem) {
      currentItem = `${currentItem} ${continuation[1]}`;
    }
  }

  flushCurrentItem();

  const findings: ReviewLedgerFinding[] = items.map((item) => ({
    source: "claude-review-summary",
    severity: "blocking",
    body: item,
    ...(url ? { url } : {}),
  }));
  return { findings, findingsUnavailable: !recognizedSection };
}

// A leading 🔴/🟡 on a heading decides severity before the word rules, using
// the same marker mapping as inline comments. 🟣 and untagged fall through.
function classifyClaudeHeadingMarker(value: string): "blocking" | "minor" | null {
  const marker = classifyClaudeInlineMarker(value.replace(/^[\s*_]+/, ""));
  return marker === "blocking" || marker === "minor" ? marker : null;
}

function classifyClaudeFindingHeading(value: string): ReviewLedgerSeverity | null {
  const marked = classifyClaudeHeadingMarker(value);
  if (marked) return marked;
  const normalized = normalizeText(value).replace(/:$/, "");
  if (/\b(?:fixed|resolved|verified|ready to merge|holds up)\b/i.test(normalized)) return null;
  // Check minor/non-blocking before blocking so "non-blocking" cannot escalate.
  if (/\b(?:minor|non-blocking|cosmetic|notes?)\b/i.test(normalized)) return "minor";
  if (/\b(?:blocking|changes requested|must fix|required fixes?)\b/i.test(normalized)) return "blocking";
  if (/\b(?:findings?|issues?|concerns?|problems?)\b/i.test(normalized)) return "medium";
  return null;
}

function isListItemLine(value: string): boolean {
  return /^\s*(?:[-*+]|\d+[.)])\s+/.test(value);
}

function nextMeaningfulLine(lines: string[], startIndex: number): string | undefined {
  for (let index = startIndex; index < lines.length; index++) {
    const line = lines[index];
    if (line.trim()) return line;
  }
  return undefined;
}

function isBoldFindingSectionLabel(
  label: string,
  trailingText: string,
  nextLine: string | undefined,
): boolean {
  const normalized = normalizeText(label).replace(/:$/, "");
  if (normalized.length === 0 || normalized.length > 80) return false;
  if (/[.!?]$/.test(normalized)) return false;
  if (trailingText.trim() && !isListItemLine(trailingText)) return false;
  return !trailingText.trim() || (nextLine !== undefined && isListItemLine(nextLine));
}

function parseProseReviewVerdict(body: string): ReviewFindingsVerdict | undefined {
  for (const line of body.split(/\r?\n/)) {
    const normalized = normalizeText(line).replace(/^\*\*|\*\*$/g, "");
    const mergeReadiness = normalized.match(/^Merge readiness:\s*(.+)$/i);
    if (mergeReadiness) {
      const verdictText = mergeReadiness[1];
      if (/\bnot\s+ready\s+to\s+merge\b|\bchanges?\s+requested\b/i.test(verdictText)) {
        return "changes_requested";
      }
      if (/\bready\s+to\s+merge\b|\bapproved?\b/i.test(verdictText)) return "approve";
    }
  }
  return undefined;
}

function stripClaudeActionNoise(lines: string[]): string {
  return lines
    .filter((line) => !/^\s*[-*]\s+\[[ xX]\]\s+/.test(line))
    .filter((line) => !/^\s*[·•]\s+Branch\s*:/i.test(line))
    .join("\n")
    .trim();
}

function hasExplicitCleanVerdict(body: string): boolean {
  return /\bno\s+(?:correctness(?:,\s*security,?\s*or\s*style)?)?\s*(?:issues?|findings?|concerns?|changes)\s+(?:were\s+)?(?:found|required)\b/i.test(body);
}

function hasFindingSignal(body: string): boolean {
  return /\b(?:one|two|three|\d+)\s+(?:minor\s+)?(?:issues?|findings?|concerns?|notes?)\b/i.test(body)
    || /\b(?:issue|finding|concern)\s+(?:undercuts|remains|requires|needs|must)\b/i.test(body)
    || /\bminor\s+(?:issue|finding|concern|note)\b/i.test(body)
    || /\bminor\s*\(\s*non-blocking\s*\)/i.test(body);
}

function isExplicitlyEmptyFindingSection(body: string): boolean {
  const normalized = normalizeText(body).replace(/^[*_`\s-]+|[*_`.\s-]+$/g, "");
  return /^(?:none|nothing|n\/a|no\s+(?:(?:blocking|minor|non-blocking|material|actionable)\s+)?(?:issues?|findings?|concerns?|changes)(?:\s+(?:were\s+)?(?:found|required))?)$/i.test(normalized);
}

// GHA review format is freeform (no machine-readable severity tags or path:line markers),
// so a start-anchored denylist of absence-of-concern and resolution phrases is used instead
// of an allowlist. Anchoring prevents false positives: "No null check is performed" does not
// match because "check" is not in the concern-noun set.
// Bullets using hedge-then-caveat phrasing ("No issues, but X is missing") contain a real
// finding after the conjunction and must NOT be classified as non-findings; bail out early
// when a contrastive conjunction follows the hedge prefix.
function isNonFindingBullet(text: string): boolean {
  const lc = normalizeText(text).toLowerCase();
  if (/\b(?:but|however|though|although)\b/.test(lc)) return false;
  if (/^no\s+(?:\w+\s+)*(?:concerns?|issues?|findings?|problems?|blocking)(?:\s|$|[,;—–-])/i.test(lc)) return true;
  if (/^nothing\s+blocking\b/i.test(lc)) return true;
  if (/^cleanly\s+resolved\b/i.test(lc)) return true;
  if (/^(?:both|all)\s+(?:blocking\s+)?(?:issues?|findings?|concerns?).{0,60}\b(?:are|were|have\s+been)\s+resolved\b/i.test(lc)) return true;
  if (/^matches?\s+the\s+spec\b/i.test(lc)) return true;
  return false;
}

function parseSectionBullets(lines: string[]): string[] {
  const bullets: string[] = [];
  let current: string | undefined;

  const flushCurrent = () => {
    if (current !== undefined) {
      const trimmed = current.trim();
      if (trimmed) bullets.push(trimmed);
      current = undefined;
    }
  };

  for (const line of lines) {
    if (/^\s*[-*]\s+\[[ xX]\]\s+/.test(line) || /^\s*[·•]\s+Branch\s*:/i.test(line)) continue;
    if (!line.trim()) {
      flushCurrent();
      continue;
    }
    // Handles standard bullets (-, *, +, 1., 1)) and the compound "1. -" format used in GHA reviews
    const match = line.match(/^\s*(?:[-*+]|\d+[.)])\s+(?:[-*]\s+)?(.+)$/);
    if (match) {
      flushCurrent();
      current = match[1];
      continue;
    }
    if (current !== undefined && /^\s{2,}/.test(line)) {
      current = `${current} ${line.trim()}`;
      continue;
    }
    flushCurrent();
  }

  flushCurrent();
  return bullets;
}

/**
 * Parses the live comment shape emitted by anthropics/claude-code-action when it runs
 * under GitHub Actions. The action has repeatedly omitted the requested verdict marker,
 * so a completed external review must not be treated as clean merely because the marker
 * is absent. Recognized finding sections are preserved; when the comment cannot be parsed
 * into structured findings, the caller is signalled via findingsUnavailable rather than
 * fabricating a synthetic block.
 */
export function extractGithubActionsClaudeReviewFindings(body: string, url?: string): ReviewFindingsBlockResult {
  const findings: ReviewLedgerFinding[] = [];
  const lines = body.split(/\r?\n/);
  const verdict = parseProseReviewVerdict(body);
  let severity: ReviewLedgerSeverity | null = null;
  let sectionLines: string[] = [];
  let recognizedSections = 0;
  let explicitlyEmptySections = 0;

  const flush = () => {
    if (!severity) {
      sectionLines = [];
      return;
    }
    const bullets = parseSectionBullets(sectionLines);
    if (bullets.length > 0) {
      const genuineFindings = bullets.filter((b) => !isNonFindingBullet(b));
      if (genuineFindings.length === 0) {
        explicitlyEmptySections += 1;
      } else {
        for (const bulletBody of genuineFindings) {
          findings.push({
            source: "claude-review-summary",
            severity,
            body: normalizeText(bulletBody),
            ...(url ? { url } : {}),
          });
        }
      }
    } else {
      const findingBody = normalizeText(stripClaudeActionNoise(sectionLines));
      if (findingBody) {
        if (isExplicitlyEmptyFindingSection(findingBody)) {
          explicitlyEmptySections += 1;
        } else {
          findings.push({
            source: "claude-review-summary",
            severity,
            body: findingBody,
            ...(url ? { url } : {}),
          });
        }
      }
    }
    sectionLines = [];
  };

  for (const [index, line] of lines.entries()) {
    const markdownHeading = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/);
    const boldHeading = line.match(/^\s*\*\*(.+?)\*\*\s*(.*)$/);
    if (markdownHeading) {
      flush();
      severity = classifyClaudeFindingHeading(markdownHeading[1]);
      if (severity) recognizedSections += 1;
      continue;
    }
    if (boldHeading) {
      const trailingText = boldHeading[2].trim();
      const nextLine = nextMeaningfulLine(lines, index + 1);
      if (!isBoldFindingSectionLabel(boldHeading[1], trailingText, nextLine)) {
        if (severity) sectionLines.push(line);
        continue;
      }

      flush();
      severity = classifyClaudeFindingHeading(boldHeading[1]);
      if (severity) {
        recognizedSections += 1;
        if (trailingText) sectionLines.push(trailingText);
      }
      continue;
    }
    if (severity) sectionLines.push(line);
  }
  flush();

  if (findings.length > 0) return { findings, ...(verdict ? { verdict } : {}), findingsUnavailable: false };
  if (verdict === "approve") return { findings: [], verdict, findingsUnavailable: false };
  if (recognizedSections > 0 && explicitlyEmptySections === recognizedSections) return { findings: [], ...(verdict ? { verdict } : {}), findingsUnavailable: false };
  if (hasExplicitCleanVerdict(body) && !hasFindingSignal(body)) return { findings: [], ...(verdict ? { verdict } : {}), findingsUnavailable: false };

  console.warn("[review-ledger] External review comment could not be parsed — treating findings as unavailable");
  return { findings: [], ...(verdict ? { verdict } : {}), findingsUnavailable: true };
}

export function formatReviewLedgerForPrompt(findings: ReviewLedgerFinding[]): string {
  if (findings.length === 0) {
    return "No unresolved external review findings.";
  }

  return findings
    .map((finding, index) => {
      const location = formatLocation(finding);
      const provenance = finding.source === "ai-implement-internal" && finding.reviewerProvenance
        ? finding.reviewerProvenance
        : undefined;
      const header = [`[external-${index + 1}]`, finding.source, provenance, finding.severity, location]
        .filter(Boolean)
        .join(" ");
      return [header, finding.body, finding.url ? `URL: ${finding.url}` : undefined].filter(Boolean).join("\n");
    })
    .join("\n\n");
}

function formatLocation(finding: ReviewLedgerFinding): string | undefined {
  if (!finding.path) return undefined;
  return typeof finding.line === "number" ? `${finding.path}:${finding.line}` : finding.path;
}

function collectChangesRequestedReviews(ghSpawn: GhSpawn, prNumber: string, findings: ReviewLedgerFinding[]): Set<string> {
  const blockingReviewerLogins = new Set<string>();
  const result = safeGhSpawn(ghSpawn, [
    "api",
    "--paginate",
    "--slurp",
    `repos/:owner/:repo/pulls/${prNumber}/reviews?per_page=100`,
  ]);
  if (!result || result.exitCode !== 0) return blockingReviewerLogins;

  const reviews = parseReviewPages(result.stdout);

  const latestActionableReviewsByReviewer = new Map<string, Record<string, unknown>>();

  reviews.forEach((review, index) => {
    if (!isRecord(review) || !isActionableReviewState(review.state)) return;

    latestActionableReviewsByReviewer.set(getReviewReviewerKey(review, index), review);
  });

  for (const review of latestActionableReviewsByReviewer.values()) {
    if (review.state !== "CHANGES_REQUESTED") continue;

    // Record the reviewer regardless of body so their unresolved inline threads stay blocking.
    const user = review.user;
    if (isRecord(user) && typeof user.login === "string") {
      blockingReviewerLogins.add(normalizeReviewerLogin(user.login));
    }

    if (typeof review.body !== "string") continue;
    const body = review.body.trim();
    if (!body) continue;

    findings.push({
      source: "github-review",
      severity: "blocking",
      body,
      ...(typeof review.html_url === "string" ? { url: review.html_url } : {}),
    });
  }

  return blockingReviewerLogins;
}

export interface ReviewCommentResult {
  findings: ReviewLedgerFinding[];
  findingsUnavailable: boolean;
  verdict?: ReviewFindingsVerdict;
  verdictSource?: ReviewLedgerSource;
}

/**
 * Classifies a single PR comment (REST issue-comment shape: `body`, `html_url`, `user.login`,
 * `user.type`) as a review verdict, or returns null when it is not a recognized review from an
 * eligible author. Shared by the post-push-review ledger collector and the `issue_comment`
 * webhook so both read the same fenced `review-findings` contract and the same author rule.
 */
export function classifyReviewIssueComment(
  comment: Record<string, unknown>,
  options: ReviewLedgerOptions = DEFAULT_REVIEW_LEDGER_OPTIONS,
): ReviewCommentResult | null {
  if (typeof comment.body !== "string" || isAiImplementComment(comment.body)) return null;

  const url = typeof comment.html_url === "string" ? comment.html_url : undefined;

  // Verdict marker path: accept only from the GitHub Actions bot or an
  // already-trusted Claude author. Other integrations must not be able to
  // supersede the latest Claude review by emitting a lookalike marker.
  if (isVerdictEligibleAuthor(comment, options)) {
    const result = extractReviewFindingsBlock(comment.body, url);
    if (result !== null) {
      return {
        findings: result.findings,
        findingsUnavailable: result.findingsUnavailable,
        ...(result.verdict !== undefined ? { verdict: result.verdict, verdictSource: "review-contract" as const } : {}),
      };
    }
  }

  // Heading-based extraction (backward compat with target repos using trusted-author
  // Claude App identity that posts without a verdict marker).
  if (isLikelyClaudeReviewComment(comment, options)) {
    return extractClaudeSummaryResult(comment.body, url);
  }

  if (isGithubActionsClaudeReviewComment(comment)) {
    const ghResult = extractGithubActionsClaudeReviewFindings(comment.body, url);
    return {
      findings: ghResult.findings,
      findingsUnavailable: ghResult.findingsUnavailable,
      ...(ghResult.verdict !== undefined ? { verdict: ghResult.verdict, verdictSource: "claude-review-summary" as const } : {}),
    };
  }

  return null;
}

/** Reads only the top-level verdict during a check probe; threads are collected after the wait. */
export function collectClaudeReviewCommentFromGh(
  ghSpawn: GhSpawn,
  prNumber: string,
  options: ReviewLedgerOptions,
): ExternalReviewFindingsResult {
  const findings: ReviewLedgerFinding[] = [];
  const out: Omit<ExternalReviewFindingsResult, "findings"> = { findingsUnavailable: false };
  collectClaudeIssueComments(ghSpawn, prNumber, findings, out, options);
  return { ...out, findings };
}

function collectClaudeIssueComments(
  ghSpawn: GhSpawn,
  prNumber: string,
  findings: ReviewLedgerFinding[],
  out: Omit<ExternalReviewFindingsResult, "findings">,
  options: ReviewLedgerOptions,
): void {
  const result = readIssueComments(ghSpawn, prNumber, options);
  if (!result || result.exitCode !== 0) {
    if (options.requireCurrentReview) out.findingsUnavailable = true;
    return;
  }

  const comments = parseReviewPages(result.stdout)
    .map((comment, index) => ({ comment, index, timestamp: reviewCommentTimestamp(comment) }))
    .sort((a, b) => b.timestamp - a.timestamp || b.index - a.index)
    .map(({ comment }) => comment);

  const start = Date.parse(options.reviewWindow?.startedAt ?? "");
  const end = Date.parse(options.reviewWindow?.completedAt ?? "");
  if (options.requireCurrentReview && !(Number.isFinite(start) && Number.isFinite(end) && start <= end)) {
    out.findingsUnavailable = true;
    return;
  }
  // Top-level Claude review comments are revision verdicts, not an append-only ledger.
  // The current head's check start binds newly created comments to this head.
  // Publication and tracker edits may follow check completion; updated_at only
  // orders revisions and never promotes an older head's edited approval.
  // Formal CHANGES_REQUESTED reviews and unresolved threads remain independently collected.
  for (const comment of comments) {
    if (!isRecord(comment)) continue;

    const classified = classifyReviewIssueComment(comment, options);
    const pending = typeof comment.body === "string"
      && isVerdictEligibleAuthor(comment, options)
      && !isAiImplementComment(comment.body)
      && /\*\*Claude is working[.…]/i.test(comment.body)
      // Final review structure takes precedence over quoted tracker text,
      // including when the final output is malformed or unrecognized.
      && !hasClaudeReviewHeading(comment.body)
      && classified === null;
    if (classified === null && !pending) continue;
    if (options.requireCurrentReview) {
      const created = Date.parse(typeof comment.created_at === "string" ? comment.created_at : "");
      if (!Number.isFinite(created)) { out.findingsUnavailable = true; return; }
      if (created < start) continue;
    }

    if (pending) {
      out.reviewPending = true;
      out.findingsUnavailable = true;
      return;
    }
    if (classified === null) continue;
    if (typeof comment.id === "number" || typeof comment.id === "string") {
      out.selectedComment = { id: comment.id, kind: classified.findingsUnavailable ? "unavailable" : classified.verdictSource ?? "claude-review-summary" };
    }
    findings.push(...classified.findings);
    if (classified.findingsUnavailable) out.findingsUnavailable = true;
    if (classified.verdict !== undefined) {
      out.verdict = classified.verdict;
      out.verdictSource = classified.verdictSource;
    }
    return;
  }
  if (options.requireCurrentReview) { out.findingsUnavailable = true; out.reviewPending = true; }
}

/** Trusted `review-findings` blocks on the PR's top-level comments, newest first. `null` when the read failed. */
export function collectReviewFindingsBlocksFromGh(
  ghSpawn: GhSpawn,
  prNumber: string,
  options: ReviewLedgerOptions,
): ReviewFindingsBlockResult[] | null {
  const result = readIssueComments(ghSpawn, prNumber, options);
  if (!result || result.exitCode !== 0) return null;
  const blocks: ReviewFindingsBlockResult[] = [];
  const comments = parseReviewPages(result.stdout)
    .map((comment, index) => ({ comment, index, timestamp: reviewCommentTimestamp(comment) }))
    .sort((a, b) => b.timestamp - a.timestamp || b.index - a.index);
  for (const { comment } of comments) {
    if (!isRecord(comment) || typeof comment.body !== "string" || isAiImplementComment(comment.body)) continue;
    if (!isVerdictEligibleAuthor(comment, options)) continue;
    const url = typeof comment.html_url === "string" ? comment.html_url : undefined;
    const block = extractReviewFindingsBlock(comment.body, url);
    if (block) blocks.push(block);
  }
  return blocks;
}

function reviewCommentTimestamp(comment: unknown): number {
  if (!isRecord(comment)) return 0;
  const value = typeof comment.updated_at === "string"
    ? comment.updated_at
    : typeof comment.created_at === "string"
      ? comment.created_at
      : "";
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function collectUnresolvedReviewThreads(
  ghSpawn: GhSpawn,
  prNumber: string,
  findings: ReviewLedgerFinding[],
  blockingReviewerLogins: Set<string>,
  options: ReviewLedgerOptions,
): void {
  let after: string | undefined;

  for (;;) {
    const result = safeGhSpawn(ghSpawn, buildReviewThreadsArgs(prNumber, after));
    if (!result || result.exitCode !== 0) return;

    const payload = parseJson(result.stdout);
    const reviewThreads = getReviewThreadsConnection(payload);
    if (!reviewThreads) return;

    collectReviewThreadFindings(reviewThreads.nodes, findings, blockingReviewerLogins, options);

    if (reviewThreads.pageInfo?.hasNextPage !== true) return;
    if (typeof reviewThreads.pageInfo.endCursor !== "string" || !reviewThreads.pageInfo.endCursor) return;

    after = reviewThreads.pageInfo.endCursor;
  }
}

/**
 * URLs of every comment on a review thread that is resolved or outdated, or undefined when the
 * thread read fails (the caller must then treat every comment as open). Matching is by comment URL,
 * which the REST `html_url` and the GraphQL `url` share, so a thread with replies still matches.
 */
export function collectClosedReviewThreadCommentUrls(ghSpawn: GhSpawn, prNumber: string): Set<string> | undefined {
  const closed = new Set<string>();
  const cursors = new Set<string>();
  let after: string | undefined;

  for (;;) {
    const result = safeGhSpawn(ghSpawn, buildReviewThreadsArgs(prNumber, after, closedThreadCommentsQuery));
    if (!result || result.exitCode !== 0) return undefined;

    const payload = parseJson(result.stdout);
    // GraphQL can return partial data alongside errors even with a successful exit.
    if (!isRecord(payload) || (payload.errors !== undefined
      && (!Array.isArray(payload.errors) || payload.errors.length > 0))) return undefined;
    const reviewThreads = getReviewThreadsConnection(payload);
    if (!reviewThreads || typeof reviewThreads.pageInfo?.hasNextPage !== "boolean") return undefined;

    for (const thread of reviewThreads.nodes) {
      if (!isRecord(thread) || typeof thread.isResolved !== "boolean"
        || typeof thread.isOutdated !== "boolean") return undefined;
      const comments = getCommentNodes(thread);
      if (!comments || !isRecord(thread.comments) || !isRecord(thread.comments.pageInfo)
        || thread.comments.pageInfo.hasNextPage !== false) return undefined;
      for (const comment of comments) {
        if (!isRecord(comment) || typeof comment.url !== "string" || !comment.url) return undefined;
        if (thread.isResolved || thread.isOutdated) closed.add(comment.url);
      }
    }

    if (!reviewThreads.pageInfo.hasNextPage) return closed;
    const cursor = reviewThreads.pageInfo.endCursor;
    if (typeof cursor !== "string" || !cursor || cursors.has(cursor)) return undefined;
    cursors.add(cursor);
    after = cursor;
  }
}

function dedupeReviewFindings(findings: ReviewLedgerFinding[]): ReviewLedgerFinding[] {
  const deduped: ReviewLedgerFinding[] = [];
  const indexByNormalizedBody = new Map<string, number>();

  for (const finding of findings) {
    const key = normalizeText(finding.body).toLowerCase();
    if (!key) continue;

    const existingIndex = indexByNormalizedBody.get(key);
    if (existingIndex === undefined) {
      indexByNormalizedBody.set(key, deduped.length);
      deduped.push(finding);
      continue;
    }

    const existing = deduped[existingIndex];
    if (!hasLineLocation(existing) && hasLineLocation(finding)) {
      deduped[existingIndex] = finding;
    }
  }

  return deduped;
}

function buildReviewThreadsArgs(prNumber: string, after?: string, query: string = reviewThreadsQuery): string[] {
  const args = [
    "api",
    "graphql",
    "-F",
    "owner={owner}",
    "-F",
    "repo={repo}",
    "-F",
    `number=${prNumber}`,
    "-f",
    `query=${query}`,
  ];

  if (after) {
    args.push("-F", `after=${after}`);
  }

  return args;
}

function collectReviewThreadFindings(
  nodes: unknown[],
  findings: ReviewLedgerFinding[],
  blockingReviewerLogins: Set<string>,
  options: ReviewLedgerOptions,
): void {
  for (const thread of nodes) {
    if (!isRecord(thread) || thread.isResolved !== false || thread.isOutdated === true) continue;

    const comments = getCommentNodes(thread);
    const latestComment = comments?.at(-1);
    if (!isRecord(latestComment) || typeof latestComment.body !== "string") continue;
    // Codex severity belongs to the originating finding, even after a human reply.
    // Keep the latest-comment behavior for all other processes.
    const originNodes = isRecord(thread.originatingComment) ? thread.originatingComment.nodes : undefined;
    // The run's own inline findings come back as open threads on the new head. Skip only a
    // thread this run started with the trailer AND whose latest comment is still the run's
    // own, so a human reply on it still gates. The originating node is required: `comments`
    // is `last: 1`, so falling back to it would test the latest comment, not the first.
    const originatingComment = Array.isArray(originNodes) ? originNodes[0] : undefined;
    const origin = Array.isArray(originNodes) ? originatingComment : comments?.[0];
    if (options.ownLogin && isRecord(originatingComment) && typeof originatingComment.body === "string"
      && isRecord(originatingComment.author) && typeof originatingComment.author.login === "string"
      && isRecord(latestComment.author) && typeof latestComment.author.login === "string"
      && originatingComment.body.trim().endsWith(AI_IMPLEMENT_INLINE_FINDING_TRAILER)
      && normalizeReviewerLogin(originatingComment.author.login) === normalizeReviewerLogin(options.ownLogin)
      && normalizeReviewerLogin(latestComment.author.login) === normalizeReviewerLogin(options.ownLogin)) {
      continue;
    }
    const findingComment = options.process.id === "codex-code-review"
      && isRecord(origin) && isRecord(origin.author)
      && typeof origin.author.login === "string"
      && isTrustedReviewAuthor(origin.author.login, options.process, options.extraAuthors)
      ? origin : latestComment;
    if (typeof findingComment.body !== "string") continue;
    if (options.headSha) {
      const commit = findingComment.commit;
      const oid = isRecord(commit) && typeof commit.oid === "string" ? commit.oid : "";
      if (oid && oid !== options.headSha) continue;
    }

    const findingBody = findingComment.body.trim();
    const replyBody = latestComment.body.trim();
    const body = findingComment !== latestComment && replyBody && replyBody !== findingBody
      ? `${findingBody}\n\nLatest reply:\n${replyBody}` : findingBody;
    if (!body) continue;

    // An unresolved inline thread only blocks when its author's current verdict is
    // CHANGES_REQUESTED. Otherwise (approved, commented, or no formal review) it is a
    // non-blocking nit that should not override the reviewer's approval.
    const author = findingComment.author;
    const authorLogin = isRecord(author) && typeof author.login === "string" ? author.login : "";
    let severity: ReviewLedgerSeverity = "medium";
    if (authorLogin && blockingReviewerLogins.has(normalizeReviewerLogin(authorLogin))) {
      severity = "blocking";
    } else if (
      options.process.classifyInline
      && authorLogin
      && isTrustedReviewAuthor(authorLogin, options.process, options.extraAuthors)
    ) {
      const marker = options.process.classifyInline(findingBody);
      if (marker === null) continue;
      severity = marker === "blocking" ? "blocking" : "minor";
    }

    findings.push({
      source: "github-review-thread",
      severity,
      body,
      ...(typeof thread.path === "string" ? { path: thread.path } : {}),
      ...(typeof thread.line === "number" ? { line: thread.line } : {}),
      ...(typeof latestComment.url === "string" ? { url: latestComment.url } : {}),
    });
  }
}

function readIssueComments(ghSpawn: GhSpawn, prNumber: string, options: ReviewLedgerOptions): GhResult | undefined {
  return options.issueComments ?? safeGhSpawn(ghSpawn, [
    "api",
    "--paginate",
    "--slurp",
    `repos/:owner/:repo/issues/${prNumber}/comments?per_page=100`,
  ]);
}

function safeGhSpawn(ghSpawn: GhSpawn, args: string[]): GhResult | undefined {
  try {
    return ghSpawn(args);
  } catch {
    return undefined;
  }
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function parseReviewPages(stdout: string): unknown[] {
  const payload = parseJson(stdout);
  if (!Array.isArray(payload)) return [];
  if (payload.every(Array.isArray)) return payload.flat();
  return payload;
}

function getReviewThreadsConnection(payload: unknown): { nodes: unknown[]; pageInfo?: Record<string, unknown> } | undefined {
  if (!isRecord(payload)) return undefined;
  const data = payload.data;
  if (!isRecord(data)) return undefined;
  const repository = data.repository;
  if (!isRecord(repository)) return undefined;
  const pullRequest = repository.pullRequest;
  if (!isRecord(pullRequest)) return undefined;
  const reviewThreads = pullRequest.reviewThreads;
  if (!isRecord(reviewThreads)) return undefined;
  if (!Array.isArray(reviewThreads.nodes)) return undefined;
  return {
    nodes: reviewThreads.nodes,
    ...(isRecord(reviewThreads.pageInfo) ? { pageInfo: reviewThreads.pageInfo } : {}),
  };
}

function getCommentNodes(thread: Record<string, unknown>): unknown[] | undefined {
  const comments = thread.comments;
  if (!isRecord(comments)) return undefined;
  return Array.isArray(comments.nodes) ? comments.nodes : undefined;
}

function isLikelyClaudeReviewComment(
  comment: Record<string, unknown>,
  options: ReviewLedgerOptions,
): comment is Record<string, unknown> & { body: string } {
  if (typeof comment.body !== "string" || isAiImplementComment(comment.body)) return false;
  return isClaudeAuthor(comment, options) && hasClaudeReviewHeading(comment.body);
}

function isGithubActionsClaudeReviewComment(comment: Record<string, unknown>): comment is Record<string, unknown> & { body: string } {
  if (typeof comment.body !== "string" || isAiImplementComment(comment.body)) return false;
  return isGithubActionsBotAuthor(comment)
    && hasClaudeReviewHeading(comment.body);
}

export function isAiImplementComment(body: string): boolean {
  // Status comments lead with a marker; inline findings end with their exact trailer.
  // Review prose may quote either marker in the middle.
  const trimmed = body.trim();
  return trimmed.startsWith("<!-- ai-implement")
    || trimmed.endsWith(AI_IMPLEMENT_INLINE_FINDING_TRAILER);
}

function isClaudeAuthor(comment: Record<string, unknown>, options: ReviewLedgerOptions): boolean {
  const user = comment.user;
  if (!isRecord(user) || typeof user.login !== "string") return false;
  // The Actions bot is trusted by the process but reads through `isGithubActionsBotAuthor`, which also checks its type.
  if (normalizeReviewerLogin(user.login) === GITHUB_ACTIONS_REVIEW_AUTHOR) return false;
  return isTrustedReviewAuthor(user.login, options.process, options.extraAuthors);
}

function isGithubActionsBotAuthor(comment: Record<string, unknown>): boolean {
  const user = comment.user;
  if (!isRecord(user) || typeof user.login !== "string") return false;
  return user.type === "Bot"
    && normalizeReviewerLogin(user.login) === GITHUB_ACTIONS_REVIEW_AUTHOR;
}

function isVerdictEligibleAuthor(comment: Record<string, unknown>, options: ReviewLedgerOptions): boolean {
  return isGithubActionsBotAuthor(comment) || isClaudeAuthor(comment, options);
}

function hasClaudeReviewHeading(body: string): boolean {
  return /(?:^|\n)\s{0,3}#{1,6}\s+(?:PR Review|Code Review|Claude Review|Follow-up Review|Code Review Complete|Review(?=\s*:|\s+complete\b|\s*$)|Changes Requested)\b/im.test(body);
}

function isClaudeBlockingHeading(value: string): boolean {
  if (classifyClaudeHeadingMarker(value) === "blocking") return true;
  const normalized = normalizeText(value);
  if (/approved|complete/i.test(normalized) && !/changes requested/i.test(normalized)) return false;
  return /^blocking\b/i.test(normalized) || /changes requested/i.test(normalized);
}

function hasLineLocation(finding: ReviewLedgerFinding): boolean {
  return typeof finding.path === "string" && typeof finding.line === "number";
}

function isActionableReviewState(value: unknown): value is "APPROVED" | "CHANGES_REQUESTED" | "DISMISSED" {
  return value === "APPROVED" || value === "CHANGES_REQUESTED" || value === "DISMISSED";
}

function getReviewReviewerKey(review: Record<string, unknown>, fallbackIndex: number): string {
  const user = review.user;
  if (!isRecord(user)) return `review:${fallbackIndex}`;
  if (typeof user.id === "number" || typeof user.id === "string") return `user-id:${user.id}`;
  if (typeof user.login === "string") return `user-login:${user.login}`;
  return `review:${fallbackIndex}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function normalizeText(value: string): string {
  return value
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

const reviewThreadsQuery = `
query($owner: String!, $repo: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        nodes {
          isResolved
          isOutdated
          path
          line
          originatingComment: comments(first: 1) {
            nodes {
              body
              commit { oid }
              author { login }
            }
          }
          comments(last: 1) {
            nodes {
              body
              url
              commit {
                oid
              }
              author {
                login
              }
            }
          }
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  }
}
`;

const closedThreadCommentsQuery = `
query($owner: String!, $repo: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        nodes {
          isResolved
          isOutdated
          comments(first: 100) {
            pageInfo { hasNextPage }
            nodes {
              url
            }
          }
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  }
}
`;
