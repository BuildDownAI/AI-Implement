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
 * prompt must guard it the same way it guards the diff.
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

/** Hit lines with the lines that declare the traced name removed. */
function filterHits(stdout: string, name: string): string[] {
  const lines = stdout.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.filter((line) => {
    const match = /^(.*?):\d+:(.*)$/.exec(line);
    // A line that declares another name but uses this one is a reader, so it
    // stays. Declarations are collected exactly as for the diff itself, so a
    // line with several declarations is filtered for each of the names it declares.
    return !(match && declaredNames(match[2]!).includes(name));
  });
}

type SearchResult = { hits: string[] } | { failed: true };

function searchName(name: string, gitSpawn: GitSpawn): SearchResult {
  try {
    const result = gitSpawn(["grep", "-n", "-I", "-w", "-F", "-e", name]);
    if (result.exitCode === 0) return { hits: filterHits(result.stdout, name) };
    // Exit 1 with no output at all is git's "no match". Exit 1 with any output
    // is a failure: a spawn that overflows its buffer reports exit 1 with
    // partial stdout and no stderr, and must not look like "no callers". The
    // check is exact, not trimmed — whitespace-only output is still output.
    if (result.exitCode === 1 && !hasOutput(result.stdout) && !hasOutput(result.stderr)) {
      return { hits: [] };
    }
    return { failed: true };
  } catch {
    return { failed: true };
  }
}

interface NameTrace {
  name: string;
  failed: boolean;
  hits: string[];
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
 * At most 40 names, 15 hits per name, and 24,000 characters are kept; when a
 * limit cuts the list, `truncated` is true and `text` ends with one line that
 * says how many names or hits were left out.
 */
export function traceChangedNames(diff: string, gitSpawn: GitSpawn): TraceResult {
  const names = collectNames(diff);
  if (names.length === 0) return { text: "", names: 0, hits: 0, truncated: false };

  const searched = names.slice(0, MAX_NAMES).map((name): NameTrace => {
    const result = searchName(name, gitSpawn);
    return "failed" in result
      ? { name, failed: true, hits: [] }
      : { name, failed: false, hits: result.hits };
  });

  const leftOutNamesByLimit = names.length - searched.length;
  let leftOutHitsByLimit = 0;
  let totalHits = 0;
  for (const trace of searched) {
    if (trace.failed) continue;
    totalHits += trace.hits.length;
    leftOutHitsByLimit += Math.max(0, trace.hits.length - MAX_HITS_PER_NAME);
  }

  const fullLines: string[] = [];
  for (const trace of searched) {
    if (trace.failed) {
      fullLines.push(`${trace.name}: not traced (search failed)`);
    } else if (trace.hits.length === 0) {
      fullLines.push(`${trace.name}: no callers found`);
    } else {
      fullLines.push(trace.name, ...trace.hits);
    }
  }
  const fullText = fullLines.join("\n");
  if (leftOutNamesByLimit === 0 && leftOutHitsByLimit === 0 && fullText.length <= MAX_TRACE_CHARS) {
    return { text: fullText, names: searched.length, hits: totalHits, truncated: false };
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
    const considered = trace.hits.slice(0, MAX_HITS_PER_NAME);
    if (!push(trace.name)) {
      // A name whose own line does not fit takes its hits with it.
      leftOutNames++;
      leftOutHits += considered.length;
      continue;
    }
    listedNames++;
    for (const hit of considered) {
      if (push(hit)) listedHits++;
      else leftOutHits++;
    }
  }

  out.push(traceCutLine(leftOutNames, leftOutHits));
  return { text: out.join("\n"), names: listedNames, hits: listedHits, truncated: true };
}
