import { describe, expect, it } from "vitest";
import {
  traceChangedNames,
  type GitSpawn,
  type GitSpawnResult,
} from "../pipeline/review-trace.js";

/** A fake git that records each call and replies by the name in `-e NAME`. */
function makeSpawn(replies: Record<string, GitSpawnResult | Error> = {}): {
  spawn: GitSpawn;
  calls: string[][];
} {
  const calls: string[][] = [];
  const spawn: GitSpawn = (args) => {
    calls.push(args);
    const name = args[args.length - 1]!;
    const reply = replies[name] ?? { stdout: "", stderr: "", exitCode: 1 };
    if (reply instanceof Error) throw reply;
    return reply;
  };
  return { spawn, calls };
}

/** A diff whose hunk adds each of `lines`, prefixed with `+`. */
function addedDiff(lines: string[]): string {
  return [
    "diff --git a/x.ts b/x.ts",
    "--- a/x.ts",
    "+++ b/x.ts",
    "@@ -0,0 +1 @@",
    ...lines.map((line) => `+${line}`),
    "",
  ].join("\n");
}

describe("traceChangedNames", () => {
  it("lists the git grep hits for each declared name and drops its declaring line", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,2 +1,2 @@",
      "-export function fooHandler() {",
      "+export function fooHandler() {",
      "+export const barValue = 1;",
      "",
    ].join("\n");
    const { spawn, calls } = makeSpawn({
      fooHandler: {
        exitCode: 0,
        stdout: [
          "src/a.ts:1:export function fooHandler() {",
          "src/c.ts:7:const result = fooHandler();",
          "docs/guide.md:4:Call fooHandler to start.",
          "",
        ].join("\n"),
      },
      barValue: {
        exitCode: 0,
        stdout: [
          "src/a.ts:2:export const barValue = 1;",
          "src/b.ts:3:const copy = barValue;",
          "",
        ].join("\n"),
      },
    });

    const result = traceChangedNames(diff, spawn);

    expect(result).toEqual({
      text: [
        "fooHandler",
        "src/c.ts:7:const result = fooHandler();",
        "docs/guide.md:4:Call fooHandler to start.",
        "barValue",
        "src/b.ts:3:const copy = barValue;",
      ].join("\n"),
      names: 2,
      hits: 3,
      truncated: false,
    });
    expect(result.text).not.toContain("export function fooHandler()");
    expect(result.text).not.toContain("export const barValue = 1;");
    expect(calls).toEqual([
      ["grep", "-n", "-I", "-w", "-F", "-e", "fooHandler"],
      ["grep", "-n", "-I", "-w", "-F", "-e", "barValue"],
    ]);
  });

  it("collects names from removed lines and hunk-header text but not file headers", () => {
    const diff = [
      "diff --git a/x.ts b/x.ts",
      "--- a/x.ts",
      "+++ b/x.ts",
      "@@ -1,3 +1,3 @@ export function removedFn() {",
      "-const oldValue = 1;",
      "+const newValue = 2;",
      " context",
      "",
    ].join("\n");
    const { spawn, calls } = makeSpawn();

    const result = traceChangedNames(diff, spawn);

    expect(result).toEqual({
      text: [
        "removedFn: no callers found",
        "oldValue: no callers found",
        "newValue: no callers found",
      ].join("\n"),
      names: 3,
      hits: 0,
      truncated: false,
    });
    expect(calls.map((args) => args[args.length - 1])).toEqual(["removedFn", "oldValue", "newValue"]);
  });

  it("traces every declaration on a line, not just the first", () => {
    const diff = addedDiff(["const firstValue = 1; const secondValue = 2;"]);
    const { spawn, calls } = makeSpawn();

    const result = traceChangedNames(diff, spawn);

    expect(calls.map((args) => args[args.length - 1])).toEqual(["firstValue", "secondValue"]);
    expect(result.names).toBe(2);
    expect(result.text).toBe(["firstValue: no callers found", "secondValue: no callers found"].join("\n"));
  });

  it("finds a declaration inside an inline block", () => {
    const diff = addedDiff(["if (ready) { const barValue = 1; }"]);
    const { spawn, calls } = makeSpawn();

    const result = traceChangedNames(diff, spawn);

    expect(calls.map((args) => args[args.length - 1])).toEqual(["barValue"]);
    expect(result.text).toBe("barValue: no callers found");
  });

  it("finds a typed constant and a typed export const", () => {
    const diff = addedDiff([
      "const maxRetries: number = 3",
      "export const handlerFn: Handler = () => {}",
    ]);
    const { spawn, calls } = makeSpawn();

    const result = traceChangedNames(diff, spawn);

    expect(calls.map((args) => args[args.length - 1])).toEqual(["maxRetries", "handlerFn"]);
    expect(result.names).toBe(2);
  });

  it("finds a method from a hunk header and from a changed method line", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -10,7 +10,7 @@" + "  async runReview(input: Input): Promise<void> {",
      "-  async runReview(input: Input): Promise<void> {",
      "+  private static buildTrace(diff: string) {",
      "",
    ].join("\n");
    const { spawn, calls } = makeSpawn();

    const result = traceChangedNames(diff, spawn);

    expect(calls.map((args) => args[args.length - 1])).toEqual(["runReview", "buildTrace"]);
    expect(result.names).toBe(2);
  });

  it("finds a getter declared with modifiers", () => {
    const diff = addedDiff(["  get reviewerId() {"]);
    const { spawn, calls } = makeSpawn();

    const result = traceChangedNames(diff, spawn);

    expect(calls.map((args) => args[args.length - 1])).toEqual(["reviewerId"]);
    expect(result.names).toBe(1);
  });

  it("gives no name for a control statement that looks like a method line", () => {
    const diff = addedDiff([
      "  if (ready) {",
      "  for (const item of items) {",
      "  return compute(value) {",
      // Four or more characters with no space before `(`, so only the
      // control-word exclusion rejects these.
      "  while(ready) {",
      "  catch(error) {",
    ]);
    const { spawn, calls } = makeSpawn();

    expect(traceChangedNames(diff, spawn)).toEqual({ text: "", names: 0, hits: 0, truncated: false });
    expect(calls).toHaveLength(0);
  });

  it("gives no name for a call that takes a callback", () => {
    const diff = addedDiff(["  forEach((item) => {"]);
    const { spawn, calls } = makeSpawn();

    expect(traceChangedNames(diff, spawn)).toEqual({ text: "", names: 0, hits: 0, truncated: false });
    expect(calls).toHaveLength(0);
  });

  it("stops a type annotation at a semicolon so the next declaration is found", () => {
    const diff = addedDiff(["let pendingValue: number; const activeValue = 1;"]);
    const { spawn, calls } = makeSpawn();

    const result = traceChangedNames(diff, spawn);

    expect(calls.map((args) => args[args.length - 1])).toEqual(["activeValue"]);
    expect(result.names).toBe(1);
  });

  it("drops a hit line that declares the traced method", () => {
    const diff = addedDiff(["  private static buildTrace(diff: string) {"]);
    const declaringLine = "src/a.ts:5:  private static buildTrace(diff: string) {";
    const { spawn } = makeSpawn({
      buildTrace: {
        exitCode: 0,
        stdout: `${declaringLine}\nsrc/b.ts:9:this.buildTrace(input);\n`,
      },
    });

    const result = traceChangedNames(diff, spawn);

    expect(result.text).toBe("buildTrace\nsrc/b.ts:9:this.buildTrace(input);");
    expect(result.hits).toBe(1);
  });

  it("drops a hit line that declares the typed constant it traces", () => {
    const diff = addedDiff(["let pendingValue: number; const activeValue = 1;"]);
    const declaringLine = "src/a.ts:1:let pendingValue: number; const activeValue = 1;";
    const { spawn } = makeSpawn({
      activeValue: { exitCode: 0, stdout: `${declaringLine}\nsrc/b.ts:2:activeValue++;\n` },
    });

    const result = traceChangedNames(diff, spawn);

    expect(result.text).toBe("activeValue\nsrc/b.ts:2:activeValue++;");
    expect(result.hits).toBe(1);
  });

  it("drops a hit line for every name it declares", () => {
    const diff = addedDiff(["const firstValue = 1; const secondValue = 2;"]);
    const declaringLine = "src/a.ts:5:const firstValue = 1; const secondValue = 2;";
    const { spawn } = makeSpawn({
      firstValue: { exitCode: 0, stdout: `${declaringLine}\nsrc/c.ts:9:firstValue();\n` },
      secondValue: { exitCode: 0, stdout: `${declaringLine}\nsrc/d.ts:9:secondValue();\n` },
    });

    const result = traceChangedNames(diff, spawn);

    expect(result.text).toBe([
      "firstValue",
      "src/c.ts:9:firstValue();",
      "secondValue",
      "src/d.ts:9:secondValue();",
    ].join("\n"));
  });

  it("drops names under four characters and searches a duplicate only once", () => {
    const diff = addedDiff([
      "const abc = 1;",
      "function dupName() {}",
      "function dupName() {}",
    ]);
    const { spawn, calls } = makeSpawn();

    const result = traceChangedNames(diff, spawn);

    expect(result.names).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]![calls[0]!.length - 1]).toBe("dupName");
  });

  it("returns an empty result and spawns nothing when the diff declares no name", () => {
    const diff = addedDiff([" * calls the function that handles it"]);
    const { spawn, calls } = makeSpawn();

    expect(traceChangedNames(diff, spawn)).toEqual({ text: "", names: 0, hits: 0, truncated: false });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["destructuring", ["const { fooName } = source;"]],
    ["var", ["var fooName = 1;"]],
    ["a generator", ["function* fooName() {"]],
    ["a default export", ["export default function fooName() {"]],
    ["a declare declaration", ["declare function fooName(): void;"]],
    ["an abstract declaration", ["abstract class FooName {"]],
    ["a multiline method signature", ["  async runReview(", "    input: Input,", "  ): Promise<void> {"]],
  ])("gives an empty trace with no truncation notice for %s", (_form, lines) => {
    const { spawn, calls } = makeSpawn();

    expect(traceChangedNames(addedDiff(lines), spawn)).toEqual({ text: "", names: 0, hits: 0, truncated: false });
    expect(calls).toHaveLength(0);
  });

  it("leaves an unrecognised name out of a trace that lists a recognised one", () => {
    const diff = addedDiff(["const knownName = 1;", "var missedName = 2;"]);
    const { spawn, calls } = makeSpawn();

    expect(traceChangedNames(diff, spawn)).toEqual({
      text: "knownName: no callers found",
      names: 1,
      hits: 0,
      truncated: false,
    });
    expect(calls.map((args) => args[args.length - 1])).toEqual(["knownName"]);
  });

  it("shows no callers found for a name whose search finds nothing", () => {
    const diff = addedDiff(["function lonelyName() {}"]);
    const { spawn } = makeSpawn();

    expect(traceChangedNames(diff, spawn)).toEqual({
      text: "lonelyName: no callers found",
      names: 1,
      hits: 0,
      truncated: false,
    });
  });

  it("keeps a hit that declares another name but uses the traced one", () => {
    const diff = addedDiff(["function fooHandler() {}"]);
    const { spawn } = makeSpawn({
      fooHandler: { exitCode: 0, stdout: "src/c.ts:7:const result = fooHandler();\n" },
    });

    const result = traceChangedNames(diff, spawn);

    expect(result.text).toBe("fooHandler\nsrc/c.ts:7:const result = fooHandler();");
    expect(result.hits).toBe(1);
  });

  describe("search failures", () => {
    it("marks a non-zero exit other than 1 as not traced and traces the other names", () => {
      const diff = addedDiff(["function alphaName() {}", "function deltaName() {}"]);
      const { spawn } = makeSpawn({
        alphaName: { exitCode: 2, stdout: "", stderr: "fatal: bad object" },
        deltaName: { exitCode: 0, stdout: "src/d.ts:1:deltaName();\n" },
      });

      const result = traceChangedNames(diff, spawn);

      expect(result.text).toBe([
        "alphaName: not traced (search failed)",
        "deltaName",
        "src/d.ts:1:deltaName();",
      ].join("\n"));
    });

    it("marks exit 1 with stderr text as not traced", () => {
      const diff = addedDiff(["function betaName() {}", "function deltaName() {}"]);
      const { spawn } = makeSpawn({
        betaName: { exitCode: 1, stdout: "", stderr: "fatal: not a git repository" },
        deltaName: { exitCode: 0, stdout: "src/d.ts:1:deltaName();\n" },
      });

      const result = traceChangedNames(diff, spawn);

      expect(result.text).toContain("betaName: not traced (search failed)");
      expect(result.text).toContain("src/d.ts:1:deltaName();");
    });

    it("marks exit 1 with partial stdout and empty stderr as not traced", () => {
      const diff = addedDiff(["function gammaName() {}"]);
      const { spawn } = makeSpawn({
        // What a spawn that overflows its buffer can return.
        gammaName: { exitCode: 1, stdout: "src/g.ts:1:gammaName();", stderr: "" },
      });

      expect(traceChangedNames(diff, spawn).text).toBe("gammaName: not traced (search failed)");
    });

    it("marks exit 1 with whitespace-only stdout as not traced and traces the other names", () => {
      const diff = addedDiff(["function etaName() {}", "function thetaName() {}"]);
      const { spawn } = makeSpawn({
        // Whitespace is output, not "no match" — trimming it would hide a failure.
        etaName: { exitCode: 1, stdout: " \n\t\n", stderr: "" },
        thetaName: { exitCode: 0, stdout: "src/t.ts:1:thetaName();\n" },
      });

      const result = traceChangedNames(diff, spawn);

      expect(result.text).toBe([
        "etaName: not traced (search failed)",
        "thetaName",
        "src/t.ts:1:thetaName();",
      ].join("\n"));
    });

    it("marks exit 1 with whitespace-only stderr as not traced and traces the other names", () => {
      const diff = addedDiff(["function iotaName() {}", "function thetaName() {}"]);
      const { spawn } = makeSpawn({
        iotaName: { exitCode: 1, stdout: "", stderr: "  \n" },
        thetaName: { exitCode: 0, stdout: "src/t.ts:1:thetaName();\n" },
      });

      const result = traceChangedNames(diff, spawn);

      expect(result.text).toBe([
        "iotaName: not traced (search failed)",
        "thetaName",
        "src/t.ts:1:thetaName();",
      ].join("\n"));
    });

    it("marks a thrown error as not traced and keeps tracing the other names", () => {
      const diff = addedDiff(["function epsilonName() {}", "function zetaName() {}"]);
      const { spawn } = makeSpawn({
        epsilonName: new Error("spawn ENOBUFS"),
        zetaName: { exitCode: 0, stdout: "src/z.ts:1:zetaName();\n" },
      });

      const result = traceChangedNames(diff, spawn);

      expect(result.text).toContain("epsilonName: not traced (search failed)");
      expect(result.text).toContain("src/z.ts:1:zetaName();");
    });
  });

  describe("limits", () => {
    it("searches only the first 40 names and reports the rest", () => {
      const lines = Array.from({ length: 41 }, (_, index) => `const name${String(index).padStart(2, "0")} = 1;`);
      const { spawn, calls } = makeSpawn();

      const result = traceChangedNames(addedDiff(lines), spawn);

      expect(calls).toHaveLength(40);
      expect(result.truncated).toBe(true);
      expect(result.names).toBe(40);
      expect(result.text.split("\n").filter((line) => line.endsWith(": no callers found"))).toHaveLength(40);
      expect(result.text.endsWith("\nTrace cut: left out 1 name")).toBe(true);
    });

    it("does not truncate at exactly 40 names", () => {
      const lines = Array.from({ length: 40 }, (_, index) => `const name${String(index).padStart(2, "0")} = 1;`);
      const { spawn, calls } = makeSpawn();

      const result = traceChangedNames(addedDiff(lines), spawn);

      expect(calls).toHaveLength(40);
      expect(result.truncated).toBe(false);
      expect(result.names).toBe(40);
      expect(result.text).not.toContain("Trace cut:");
    });

    it("keeps 15 hits per name and reports the rest", () => {
      const diff = addedDiff(["function manyName() {}"]);
      const hits = Array.from({ length: 16 }, (_, index) => `src/m.ts:${index + 1}:manyName();`);
      const { spawn } = makeSpawn({ manyName: { exitCode: 0, stdout: `${hits.join("\n")}\n` } });

      const result = traceChangedNames(diff, spawn);

      expect(result.truncated).toBe(true);
      expect(result.hits).toBe(15);
      expect(result.text.split("\n").filter((line) => line.endsWith("manyName();"))).toHaveLength(15);
      expect(result.text.endsWith("\nTrace cut: left out 1 hit")).toBe(true);
    });

    it("does not truncate at exactly 15 hits", () => {
      const diff = addedDiff(["function manyName() {}"]);
      const hits = Array.from({ length: 15 }, (_, index) => `src/m.ts:${index + 1}:manyName();`);
      const { spawn } = makeSpawn({ manyName: { exitCode: 0, stdout: `${hits.join("\n")}\n` } });

      const result = traceChangedNames(diff, spawn);

      expect(result.truncated).toBe(false);
      expect(result.hits).toBe(15);
      expect(result.text).not.toContain("Trace cut:");
    });

    it("counts the 15-hit limit after declaring lines are removed", () => {
      const diff = addedDiff(["function sharedName() {}"]);
      const lines = [
        "src/s.ts:1:function sharedName() {",
        ...Array.from({ length: 15 }, (_, index) => `src/s.ts:${index + 2}:sharedName();`),
      ];
      const { spawn } = makeSpawn({ sharedName: { exitCode: 0, stdout: `${lines.join("\n")}\n` } });

      const result = traceChangedNames(diff, spawn);

      expect(result.truncated).toBe(false);
      expect(result.hits).toBe(15);
    });

    it("keeps the trace at or under 24,000 characters and cuts whole lines only", () => {
      const name = "abcdef";
      const hitA = "f.ts:1:abcdef();";
      const hitB = `g.ts:2:${"z".repeat(24_000)}`;
      const diff = addedDiff([`function ${name}() {}`]);
      const { spawn } = makeSpawn({
        [name]: { exitCode: 0, stdout: `${hitA}\n${hitB}\n` },
      });

      const result = traceChangedNames(diff, spawn);

      expect(result.truncated).toBe(true);
      expect(result.text.length).toBeLessThanOrEqual(24_000);
      expect(result.text).toContain(name);
      expect(result.text).toContain(hitA);
      expect(result.text).not.toContain(hitB);
      expect(result.text.endsWith("\nTrace cut: left out 1 hit")).toBe(true);
      // A name whose hits were all cut must not claim it has no callers.
      expect(result.text).not.toContain("no callers found");
      for (const line of result.text.split("\n")) {
        if (line === name || line === "Trace cut: left out 1 hit") continue;
        expect(line).toBe(hitA);
      }
    });

    it("keeps a name line whose hits were all cut and does not claim it has no callers", () => {
      const name = "abcdef";
      const hitA = `f.ts:1:${"z".repeat(24_000)}`;
      const hitB = `g.ts:2:${"z".repeat(24_000)}`;
      const diff = addedDiff([`function ${name}() {}`]);
      const { spawn } = makeSpawn({ [name]: { exitCode: 0, stdout: `${hitA}\n${hitB}\n` } });

      const result = traceChangedNames(diff, spawn);

      expect(result.truncated).toBe(true);
      expect(result.names).toBe(1);
      expect(result.hits).toBe(0);
      expect(result.text).toBe(`${name}\nTrace cut: left out 2 hits`);
      expect(result.text).not.toContain("no callers found");
    });

    it("does not truncate at exactly 24,000 characters", () => {
      const name = "abcdef";
      // "abcdef\n" is 7 characters; the hit line must be 23,993 to total 24,000.
      const hit = `f.ts:1:${"z".repeat(23_993 - "f.ts:1:".length)}`;
      const diff = addedDiff([`function ${name}() {}`]);
      const { spawn } = makeSpawn({ [name]: { exitCode: 0, stdout: `${hit}\n` } });

      const result = traceChangedNames(diff, spawn);

      expect(`${name}\n${hit}`).toHaveLength(24_000);
      expect(result.truncated).toBe(false);
      expect(result.text).toBe(`${name}\n${hit}`);
      expect(result.hits).toBe(1);
    });
  });
});
