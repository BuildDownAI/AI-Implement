// Add-ons stay removable: deleting an add-on's folder must leave the build and every other add-on intact.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ADDONS = join(SRC, "addons");

/**
 * Every literal module specifier in `source`, read from its syntax tree: imports and re-exports of every kind, type-only ones included, `import()` calls and types, `require` calls, module augmentations, and triple-slash path references.
 * The tree rather than `ts.preProcessFile`, which reports no `export * as ns from` and no parenthesized `import()` path in TypeScript 5.9.
 */
function moduleSpecifiers(source: string): string[] {
  const file = ts.createSourceFile("source.ts", source, ts.ScriptTarget.Latest, true);
  const specifiers = file.referencedFiles.map((reference) => reference.fileName);
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name)) {
      specifiers.push(node.name.text);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteralLike(node.moduleReference.expression)) {
      specifiers.push(node.moduleReference.expression.text);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
      specifiers.push(node.argument.literal.text);
    } else if (ts.isCallExpression(node) && isImportOrRequire(node.expression) && node.arguments.length > 0) {
      const argument = unwrapped(node.arguments[0]);
      if (ts.isStringLiteralLike(argument)) specifiers.push(argument.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return specifiers;
}

function isImportOrRequire(callee: ts.Expression): boolean {
  return callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require");
}

/** An expression without the parentheses, `as`, `satisfies` and type assertions around it, which leave a literal path a literal. */
function unwrapped(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current) || ts.isTypeAssertionExpression(current)) {
    current = current.expression;
  }
  return current;
}

/** The path a specifier names, or null for a package, which cannot name a file under src: package.json declares no `exports`, `imports` or paths. */
function targetOf(file: string, specifier: string): string | null {
  if (specifier.startsWith("file:")) return fileURLToPath(specifier);
  if (specifier.startsWith(".") || isAbsolute(specifier)) return resolve(dirname(file), specifier);
  return null;
}

/** The name of the add-on folder a path is in, or null for a path outside src/addons/. */
function addonOf(path: string): string | null {
  const inAddons = relative(ADDONS, path);
  if (inAddons === "" || inAddons.startsWith("..") || isAbsolute(inAddons)) return null;
  return inAddons.split(sep)[0];
}

/** Each import in `source`, the text of `file`, that the rule refuses. */
function boundaryViolations(file: string, source: string): string[] {
  const from = addonOf(file);
  const violations: string[] = [];
  for (const specifier of moduleSpecifiers(source)) {
    const target = targetOf(file, specifier);
    const to = target === null ? null : addonOf(target);
    if (to === null || to === from) continue;
    const importer = from === null ? relative(SRC, file) : `${relative(SRC, file)}, in the add-on ${from},`;
    violations.push(`${importer} imports "${specifier}" from the add-on ${to}`);
  }
  return violations;
}

describe("the add-on import rule", () => {
  it("holds for every .ts file under src", () => {
    const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts"));

    expect(files.flatMap((file) => boundaryViolations(join(SRC, file), readFileSync(join(SRC, file), "utf8")))).toEqual([]);
  });

  describe("refuses an import of an add-on from outside src/addons/", () => {
    const host = join(SRC, "restate", "tools.ts");

    it.each([
      ["a value import", 'import { ADDON_ID } from "../addons/release/id.js";'],
      ["a type-only import", 'import type { ReleaseSettings } from "../addons/release/settings.js";'],
      ["an import for its side effects", 'import "../addons/release/addon.js";'],
      ["a re-export", 'export { releaseDecisionGate } from "../addons/release/restate/gate.js";'],
      ["a type-only re-export", 'export type { ReleaseSettings } from "../addons/release/settings.js";'],
      ["a namespace re-export", 'export * as release from "../addons/release/id.js";'],
      ["a type-only namespace re-export", 'export type * as release from "../addons/release/id.js";'],
      ["an import() call with a written path", 'const addon = await import("../addons/release/addon.js");'],
      ["an import() call with a template literal", "const addon = await import(`../addons/release/addon.js`);"],
      ["an import() call whose path is cast", 'const addon = await import("../addons/release/addon.js" as const);'],
      ["an import() call whose path is checked with satisfies", 'const addon = await import("../addons/release/addon.js" satisfies string);'],
      ["an import() call whose path is in parentheses", 'const addon = await import(("../addons/release/addon.js"));'],
      ["a require call", 'const addon = require("../addons/release/addon.js");'],
      ["a module augmentation", 'export {};\ndeclare module "../addons/release/record.js" {\n  interface ReleaseRecord { extra: boolean }\n}'],
      ["a triple-slash path reference", '/// <reference path="../addons/release/types.d.ts" />\nexport {};'],
      ["an import() type", 'type Gate = typeof import("../addons/release/restate/gate.js");'],
      ["an absolute path", `import "${join(ADDONS, "release", "addon.js").replaceAll("\\", "/")}";`],
      ["a file URL", `import "${pathToFileURL(join(ADDONS, "release", "addon.js")).href}";`],
    ])("%s", (_label, source) => {
      expect(boundaryViolations(host, source)).toHaveLength(1);
    });

    it("from a test outside src/addons/ as well", () => {
      expect(boundaryViolations(join(SRC, "__tests__", "release.test.ts"), 'import { ADDON_ID } from "../addons/release/id.js";')).toHaveLength(1);
    });
  });

  it("refuses an import of one add-on from another", () => {
    expect(boundaryViolations(join(ADDONS, "notes", "restate", "tools.ts"), 'import type { ReleaseRecord } from "../../release/record.js";')).toEqual([
      `addons${sep}notes${sep}restate${sep}tools.ts, in the add-on notes, imports "../../release/record.js" from the add-on release`,
    ]);
  });

  it("lets an add-on import host code, its own files and packages", () => {
    const source = [
      'import { z } from "zod";',
      'import * as restate from "@restatedev/restate-sdk";',
      'import { getDb } from "../../../dedup.js";',
      'import type { AddonManifest } from "../../../addon-loader.js";',
      'import { ADDON_ID } from "../id.js";',
      'import { readUnreleasedChanges } from "../unreleased.js";',
    ].join("\n");

    expect(boundaryViolations(join(ADDONS, "release", "restate", "tools.ts"), source)).toEqual([]);
  });

  it("ignores an import() whose path is computed, as the loader's is", () => {
    expect(boundaryViolations(join(SRC, "addon-loader.ts"), "const mod = await import(pathToFileURL(join(dir, \"addon.js\")).href);")).toEqual([]);
  });
});
