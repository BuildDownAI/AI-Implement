// Add-ons stay removable: deleting an add-on's folder must leave the build and every other add-on intact.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ADDONS = join(SRC, "addons");

/** Every module specifier TypeScript reads in `source`: type-only imports, re-exports, `import()` calls and `import()` types included. */
function moduleSpecifiers(source: string): string[] {
  return ts.preProcessFile(source, true, true).importedFiles.map((file) => file.fileName);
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
      ["an import() call with a written path", 'const addon = await import("../addons/release/addon.js");'],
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
