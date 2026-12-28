/**
 * Caller trace for the post-push review.
 *
 * Reads a PR diff, finds the names it declares, and lists every caller and
 * reader of each one with `git grep`. The list is built here so the review
 * model only has to check it rather than search for callers itself.
 *
 * This module is pure: the git command is injected, so it can be tested
 * without a repository and without a network. It never throws — a failed
 * search becomes a visible line in the trace, because the review is the merge
 * gate and a trace failure must not fail the review.
 *
 * The returned text is PR-branch file text, so a caller that puts it in a
 * prompt must guard it the same way it guards the diff. The one thing this
 * module does to the text itself is escape the `<` of a `caller_trace` tag in a
 * hit line, so repository text cannot close the block the prompts wrap it in.
 */

export interface GitSpawnResult {
  stdout: string;
  stderr?: string;
  exitCode: number;
}

export type GitSpawn = (args: string[]) => GitSpawnResult;

export interface TraceResult {
  /** The trace, one name or hit per line. Empty when the diff declares no name. */
  text: string;
  /** How many names `text` lists (names left out are not counted). */
  names: number;
  /** How many `git grep` hit lines `text` lists. */
  hits: number;
  /** True when a limit cut the trace; `text` then ends with the left-out count line. */
  truncated: boolean;
}

const MAX_NAMES = 40;
const MAX_HITS_PER_NAME = 15;
const MAX_TRACE_CHARS = 24_000;
const MIN_NAME_LENGTH = 4;

/**
 * A declaration, at the start of the line or after a code boundary (`;`, `{`,
 * `}`), with optional indentation and `export`/`async`:
 *
 *   function NAME / class NAME / interface NAME / type NAME / enum NAME
 *   const NAME = / let NAME = / const NAME: TYPE = / let NAME: TYPE =
 *
 * Requiring a boundary keeps prose such as "calls the function that…" from
 * producing a name, while still finding a second declaration on one line
 * (`const a = 1; const b = 2;`) or one inside an inline block
 * (`if (ready) { const b = 1; }`). The type annotation stops at `;`, so it
 * cannot run past the end of its own declaration into the next statement.
 * Other forms are not recognised: no destructured constants, no `var`, no
 * generators, no `default`, no `declare`/`abstract`.
 *
 * Class methods are matched separately by `methodName`, because they are
 * anchored to the whole line and need a balanced parameter list.
 */
const DECLARATION =
  /(?:^|[;{}])[ \t]*(?:export[ \t]+)?(?:async[ \t]+)?(?:(?:function|class|interface|type|enum)[ \t]+([A-Za-z_$][\w$]*)|(?:const|let)[ \t]+([A-Za-z_$][\w$]*)(?::[^=;\n]+)?[ \t]*=)/g;

/** Modifiers that may precede a class method's name. */
const METHOD_MODIFIERS = new Set([
  "public",
  "private",
  "protected",
  "static",
  "async",
  "readonly",
  "override",
  "get",
  "set",
]);

/** Control words that begin a statement, never a method declaration. */
const CONTROL_WORDS = new Set(["if", "for", "while", "switch", "catch", "function", "return"]);

function isIdentifierStart(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z_$]/.test(ch);
}

function isIdentifierPart(ch: string | undefined): boolean {
  return ch !== undefined && /[\w$]/.test(ch);
}

/**
 * The name a class method line declares, if any.
 *
 * A method line is indentation, optional modifiers, the name, a parameter list,
 * and a body that opens on the same line:
 *
 *   async runReview(input: Input): Promise<void> {
 *   private static buildTrace(diff: string) {
 *   get reviewerId() {
 *
 * The parameter list is balanced by counting parentheses, so a call that takes
 * a callback (`forEach((item) => {`) is not mistaken for a declaration. Control
 * words are rejected, so `if (ready) {`, `for (…) {` and `return f(x) {` give
 * no name.
 */
function methodName(text: string): string | undefined {
  let i = 0;
  while (text[i] === " " || text[i] === "\t") i++;

  // Consume leading modifiers, each followed by whitespace.
  for (;;) {
    const start = i;
    while (isIdentifierPart(text[i])) i++;
    const word = text.slice(start, i);
    if (word !== "" && METHOD_MODIFIERS.has(word) && (text[i] === " " || text[i] === "\t")) {
      while (text[i] === " " || text[i] === "\t") i++;
      continue;
    }
    // Not a modifier: rewind and read the name from here.
    i = start;
    break;
  }

  const nameStart = i;
  if (!isIdentifierStart(text[i])) return undefined;
  i++;
  while (isIdentifierPart(text[i])) i++;
  const name = text.slice(nameStart, i);
  if (CONTROL_WORDS.has(name)) return undefined;
  if (text[i] !== "(") return undefined;

  // Balance the parameter list. A call with an unclosed outer parenthesis, such
  // as `forEach((item) => {`, never reaches depth zero and is not a method.
  let depth = 0;
  for (; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")") {
      depth--;
      if (depth === 0) break;
    }
  }
  if (depth !== 0) return undefined;

  // The body must open on this line; a declaration split over lines is not a
  // method line.
  return /\{[ \t]*$/.test(text.slice(i + 1)) ? name : undefined;
}

/** Every name the text declares, in the order it declares them. */
function declaredNames(text: string): string[] {
  const names: string[] = [];
  // The regex is shared and stateful (`g`), so reset it before every scan.
  DECLARATION.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DECLARATION.exec(text)) !== null) {
    const name = match[1] ?? match[2];
    if (name) names.push(name);
    // A zero-length match would loop forever; none of the forms can match empty.
    if (match.index === DECLARATION.lastIndex) DECLARATION.lastIndex++;
  }
  // Method lines are anchored to the whole line and need a balanced parameter
  // list, so they are matched separately rather than by the regex above.
  const method = methodName(text);
  if (method) names.push(method);
  return names;
}

/** Names declared by a diff's `+`/`-` lines and hunk-header text, first seen first. */
function collectNames(diff: string): string[] {
  const names = new Set<string>();
  const add = (name: string | undefined): void => {
    if (name && name.length >= MIN_NAME_LENGTH) names.add(name);
  };
  for (const line of diff.split("\n")) {
    if (line.startsWith("@@")) {
      // The text after the closing `@@` of a hunk header repeats the enclosing
      // declaration, which is often the only place a changed body names it.
      const second = line.indexOf("@@", 2);
      if (second !== -1) for (const name of declaredNames(line.slice(second + 2))) add(name);
      continue;
    }
    // Removing one marker leaves `+++`/`---` headers as `++`/`--`, which the
    // boundary-anchored matcher rejects, so file headers contribute no names.
    if (line.startsWith("+") || line.startsWith("-")) {
      for (const name of declaredNames(line.slice(1))) add(name);
    }
  }
  return [...names];
}

/** True when the text carries any output at all — whitespace counts. */
function hasOutput(text: string | undefined): boolean {
  return text !== undefined && text !== "";
}

/**
 * The one edit made to a hit line: the `<` of a `caller_trace` tag becomes
 * `&lt;`, in either letter case and for both the opening and closing form.
 * Applied to the whole line, because a file path can carry the tag too. Other
 * `<` characters, such as the one in `Promise<void>`, are left alone.
 */
function escapeTraceTag(line: string): string {
  return line.replace(/<(?=\/?caller_trace)/gi, "&lt;");
}

type SearchResult = { hits: string[]; total: number } | { failed: true };

function searchName(name: string, gitSpawn: GitSpawn): SearchResult {
  try {
    const result = gitSpawn(["grep", "-n", "-I", "-w", "-F", "-e", name]);
    if (result.exitCode === 0) {
      const lines = result.stdout.split("\n");
      // Only the empty element after the final newline is dropped; an interior
      // empty line is output and stays a hit.
      if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
      return {
        // Slice before escaping, so only the lines that can be listed are
        // scanned. `total` keeps the count of every hit for the `Trace cut` line.
        hits: lines.slice(0, MAX_HITS_PER_NAME).map(escapeTraceTag),
        total: lines.length,
      };
    }
    // Exit 1 with no output at all is git's "no match". Exit 1 with any output
    // is a failure: a spawn that overflows its buffer reports exit 1 with
    // partial stdout and no stderr, and must not look like "no callers". The
    // check is exact, not trimmed — whitespace-only output is still output.
    if (result.exitCode === 1 && !hasOutput(result.stdout) && !hasOutput(result.stderr)) {
      return { hits: [], total: 0 };
    }
    return { failed: true };
  } catch {
    return { failed: true };
  }
}

interface NameTrace {
  name: string;
  failed: boolean;
  /** At most `MAX_HITS_PER_NAME` lines, already escaped. */
  hits: string[];
  /** How many hit lines the search returned before the per-name limit. */
  total: number;
}

function traceCutLine(names: number, hits: number): string {
  const parts: string[] = [];
  if (names > 0) parts.push(`${names} ${names === 1 ? "name" : "names"}`);
  if (hits > 0) parts.push(`${hits} ${hits === 1 ? "hit" : "hits"}`);
  return `Trace cut: left out ${parts.join(" and ")}`;
}

/**
 * List every caller and reader of each name the diff declares.
 *
 * `text` puts each name on its own line followed by its `git grep -n` hits
 * (`path:line:text`), or `NAME: no callers found` when the search found none.
 * Hit lines are listed exactly as `git grep` prints them, declaring lines
 * included; a declaring line counts toward the 15 hits for its name. At most
 * 40 names, 15 hits per name, and 24,000 characters are kept; when a limit cuts
 * the list, `truncated` is true and `text` ends with one line that says how
 * many names or hits were left out.
 */
export function traceChangedNames(diff: string, gitSpawn: GitSpawn): TraceResult {
  const names = collectNames(diff);
  if (names.length === 0) return { text: "", names: 0, hits: 0, truncated: false };

  const searched = names.slice(0, MAX_NAMES).map((name): NameTrace => {
    const result = searchName(name, gitSpawn);
    return "failed" in result
      ? { name, failed: true, hits: [], total: 0 }
      : { name, failed: false, hits: result.hits, total: result.total };
  });

  const leftOutNamesByLimit = names.length - searched.length;
  let leftOutHitsByLimit = 0;
  let totalHits = 0;
  for (const trace of searched) {
    if (trace.failed) continue;
    // Counts use every hit the search returned, not the at-most-15 listed, so
    // the `Trace cut` line is right even when a name is cut hard.
    totalHits += trace.total;
    leftOutHitsByLimit += Math.max(0, trace.total - MAX_HITS_PER_NAME);
  }

  // `trace.hits` holds at most 15 lines, so no call here spreads an unbounded
  // number of arguments. The length is summed as lines are added and `join`
  // runs only when the whole text fits: a single hit can be near the 16 MiB
  // buffer, and 40 of those would exceed V8's string limit and throw.
  const fullLines: string[] = [];
  let fullLength = 0;
  for (const trace of searched) {
    const lines = trace.failed
      ? [`${trace.name}: not traced (search failed)`]
      : trace.hits.length === 0
        ? [`${trace.name}: no callers found`]
        : [trace.name, ...trace.hits];
    for (const line of lines) {
      fullLength += (fullLines.length === 0 ? 0 : 1) + line.length;
      fullLines.push(line);
    }
  }
  if (leftOutNamesByLimit === 0 && leftOutHitsByLimit === 0 && fullLength <= MAX_TRACE_CHARS) {
    return { text: fullLines.join("\n"), names: searched.length, hits: totalHits, truncated: false };
  }

  // Reserve room for the final line using upper bounds, so the counts it
  // reports can only shorten it and the finished text cannot exceed the cap.
  const reserved = traceCutLine(names.length, totalHits).length;
  const budget = MAX_TRACE_CHARS - reserved - 1;

  const out: string[] = [];
  let used = 0;
  let listedNames = 0;
  let listedHits = 0;
  let leftOutNames = leftOutNamesByLimit;
  let leftOutHits = leftOutHitsByLimit;

  const push = (line: string): boolean => {
    const added = (out.length === 0 ? 0 : 1) + line.length;
    if (used + added > budget) return false;
    out.push(line);
    used += added;
    return true;
  };

  for (const trace of searched) {
    if (trace.failed) {
      if (push(`${trace.name}: not traced (search failed)`)) listedNames++;
      else leftOutNames++;
      continue;
    }
    if (trace.hits.length === 0) {
      if (push(`${trace.name}: no callers found`)) listedNames++;
      else leftOutNames++;
      continue;
    }
    // `searchName` already cut the hits to the per-name limit and escaped them,
    // so the budget counts the text that will be listed.
    if (!push(trace.name)) {
      // A name whose own line does not fit takes its hits with it.
      leftOutNames++;
      leftOutHits += trace.hits.length;
      continue;
    }
    listedNames++;
    for (const hit of trace.hits) {
      if (push(hit)) listedHits++;
      else leftOutHits++;
    }
  }

  out.push(traceCutLine(leftOutNames, leftOutHits));
  return { text: out.join("\n"), names: listedNames, hits: listedHits, truncated: true };
}
