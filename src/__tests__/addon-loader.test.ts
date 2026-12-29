import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as restate from "@restatedev/restate-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ADDON_IMPORT_TIME_LIMIT_MS, addonTableName, loadAddons, type AddonLoadResult } from "../addon-loader.js";
import { createRestateEndpointHandler } from "../restate/endpoint.js";
import { TOOL_NAME_SHAPE } from "../mcp.js";
import { makeAddonManifest } from "./helpers/builders.js";
import { testDir } from "./helpers/test-dir.js";

const VERSION = "2.0.1";

afterEach(() => {
  vi.useRealTimers();
});

/** A manifest as an add-on's author writes it, with a fresh id unless the test gives one. Overrides may make it invalid, so they are not typed. */
function manifest(name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...makeAddonManifest({ name }), ...overrides };
}

function addAddon(root: string, folder: string, source: string, file = "addon.ts"): void {
  mkdirSync(join(root, folder), { recursive: true });
  writeFileSync(join(root, folder, file), source);
}

function exportManifest(value: Record<string, unknown>): string {
  return `export default ${JSON.stringify(value)};\n`;
}

/** An entry whose manifest carries tools, each given as its source, since a tool's handler is a function JSON cannot hold. */
function exportManifestWithTools(value: Record<string, unknown>, tools: Record<string, string>): string {
  const entries = Object.entries(tools).map(([toolName, source]) => `${JSON.stringify(toolName)}: ${source}`).join(", ");
  return `export default { ...${JSON.stringify(value)}, tools: { ${entries} } };\n`;
}

/** A tool's source in the shape `addonTool()` returns, with options the stand-in builder never reads. */
const TOOL_SOURCE = '{ options: { description: "d" }, handler: async () => ({ content: [] }) }';

/** Stands in for the tools module's `buildAddonTool`, whose real options these declarations lack; tools.test.ts tests the real one with the loader. */
const standInBuild = (addonId: string, declared: unknown): unknown => ({ builtFor: addonId, declared });

/** The add-on's folder name, from the `addon.js` URL the loader imports. */
function folderOf(url: string): string {
  return new URL(url).pathname.split("/").at(-2) ?? "";
}

/** A request identity public key in the SDK's format, so a real endpoint build validates signatures and logs no unsigned warning. */
const TEST_IDENTITY_KEY = "publickeyv1_7zRnddcNVsSaCEDgDRvNZGk5JwnQmuWaWvCgjGUFNAWN";

/**
 * A root holding one empty folder per manifest, imported through an importFn that hands each folder its manifest.
 * Services are definitions and functions, which no JSON source can hold, so the manifests are given as values.
 */
function rootOf(manifests: Record<string, Record<string, unknown>>): { root: string; importFn: (url: string) => Promise<unknown> } {
  const root = testDir("addons");
  for (const folder of Object.keys(manifests)) addAddon(root, folder, "");
  return { root, importFn: (url) => Promise.resolve({ default: manifests[folderOf(url)] }) };
}

/** Startup's endpoint builder, with a test key in place of the sidecar's. */
function realBuild(services: readonly unknown[]): unknown {
  return createRestateEndpointHandler(services as Parameters<typeof createRestateEndpointHandler>[0], [TEST_IDENTITY_KEY]);
}

/** A Restate object as an add-on's `restate/` folder declares one. */
function gate(name: string) {
  return restate.object({ name, handlers: { get: async () => "open" } });
}

describe("loadAddons", () => {
  it("returns an empty list when the root folder does not exist", async () => {
    expect(await loadAddons({ root: join(testDir("addons"), "missing"), orchestratorVersion: VERSION })).toEqual([]);
  });

  it("ignores a file in the root", async () => {
    const root = testDir("addons");
    writeFileSync(join(root, "README.md"), "a file, not a folder\n");
    const demo = manifest("demo");
    addAddon(root, "demo", exportManifest(demo));

    expect(await loadAddons({ root, orchestratorVersion: VERSION })).toEqual([{ name: "demo", state: "loaded", manifest: demo, toolHandlers: {} }]);
  });

  it("fails a folder with no addon.ts or addon.js as no-entry", async () => {
    const root = testDir("addons");
    addAddon(root, "empty", "no entry here\n", "notes.md");

    expect(await loadAddons({ root, orchestratorVersion: VERSION })).toEqual([
      { name: "empty", state: "failed", code: "no-entry", error: `${join(root, "empty")} has no addon.ts or addon.js` },
    ]);
  });

  it("fails an entry that throws when it is imported as import-failed, a missing module inside it included", async () => {
    const root = testDir("addons");
    addAddon(root, "broken", 'import "./missing.js";\nexport default {};\n');
    addAddon(root, "thrower", 'throw new Error("the add-on could not start");\n');

    const [broken, thrower] = await loadAddons({ root, orchestratorVersion: VERSION });

    expect(broken).toMatchObject({ name: "broken", state: "failed", code: "import-failed" });
    expect(broken.state === "failed" && broken.error).toContain("missing.js");
    expect(thrower).toEqual({ name: "thrower", state: "failed", code: "import-failed", error: "the add-on could not start" });
  });

  it("fails a missing default export, or one that fails the schema, as invalid-manifest naming the field at fault", async () => {
    const root = testDir("addons");
    addAddon(root, "badid", exportManifest(manifest("badid", { id: "2F1C9A3E-8B7D-4E21-9C0A-5D6E7F8A9B0C" })));
    addAddon(root, "badname", exportManifest(manifest("badname", { name: "bad-name" })));
    addAddon(root, "badunderscore", exportManifest(manifest("badunderscore", { name: "bad_name" })));
    addAddon(root, "nodefault", "export const manifest = {};\n");
    addAddon(root, "notitle", exportManifest(manifest("notitle", { title: "" })));
    addAddon(root, "typo", exportManifest(manifest("typo", { orchestrator_major: 2 })));

    expect(await loadAddons({ root, orchestratorVersion: VERSION })).toEqual([
      { name: "badid", state: "failed", code: "invalid-manifest", error: "id: must be a lowercase UUID" },
      {
        name: "badname",
        state: "failed",
        code: "invalid-manifest",
        error: "name: must start with a lowercase letter and hold only lowercase letters and digits, at most 32",
      },
      {
        name: "badunderscore",
        state: "failed",
        code: "invalid-manifest",
        error: "name: must start with a lowercase letter and hold only lowercase letters and digits, at most 32",
      },
      { name: "nodefault", state: "failed", code: "invalid-manifest", error: "its entry, addon.ts (addon.js once built), has no default export" },
      { name: "notitle", state: "failed", code: "invalid-manifest", error: expect.stringMatching(/^title: /) },
      { name: "typo", state: "failed", code: "invalid-manifest", error: 'manifest: Unrecognized key: "orchestrator_major"' },
    ]);
  });

  it("fails a manifest whose name differs from its folder as name-mismatch, naming both", async () => {
    const root = testDir("addons");
    const other = manifest("other");
    addAddon(root, "demo", exportManifest(other));

    expect(await loadAddons({ root, orchestratorVersion: VERSION })).toEqual([
      { name: "demo", state: "failed", code: "name-mismatch", error: 'the manifest\'s name is "other" and its folder is "demo"', id: other.id },
    ]);
  });

  it("fails a manifest built for another major as wrong-major, naming both majors", async () => {
    const root = testDir("addons");
    const oldmajor = manifest("oldmajor", { orchestratorMajor: 1 });
    addAddon(root, "oldmajor", exportManifest(oldmajor));

    expect(await loadAddons({ root, orchestratorVersion: VERSION })).toEqual([
      { name: "oldmajor", state: "failed", code: "wrong-major", error: "built for orchestrator major 1, and this orchestrator is major 2", id: oldmajor.id },
    ]);
  });

  it("fails both of two folders whose manifests give one id as duplicate-id, each naming the other", async () => {
    const root = testDir("addons");
    const id = randomUUID();
    addAddon(root, "copy", exportManifest(manifest("copy", { id })));
    addAddon(root, "demo", exportManifest(manifest("demo", { id })));

    expect(await loadAddons({ root, orchestratorVersion: VERSION })).toEqual([
      { name: "copy", state: "failed", code: "duplicate-id", error: `its id ${id} is also the id of demo`, id },
      { name: "demo", state: "failed", code: "duplicate-id", error: `its id ${id} is also the id of copy`, id },
    ]);
  });

  it("loads a valid manifest written in TypeScript", async () => {
    const root = testDir("addons");
    const demo = manifest("demo");
    const { orchestratorMajor, ...rest } = demo;
    addAddon(root, "demo", `const major: number = ${String(orchestratorMajor)};\nexport default { ...${JSON.stringify(rest)}, orchestratorMajor: major };\n`);

    expect(await loadAddons({ root, orchestratorVersion: VERSION })).toEqual([{ name: "demo", state: "loaded", manifest: demo, toolHandlers: {} }]);
  });

  it("loads a valid manifest from an addon.js entry alone, as the image holds", async () => {
    const root = testDir("addons");
    const demo = manifest("demo");
    addAddon(root, "demo", exportManifest(demo), "addon.js");

    expect(await loadAddons({ root, orchestratorVersion: VERSION })).toEqual([{ name: "demo", state: "loaded", manifest: demo, toolHandlers: {} }]);
  });

  it("loads a valid add-on beside a failing one in the same call", async () => {
    const root = testDir("addons");
    addAddon(root, "broken", 'import "./missing.js";\nexport default {};\n');
    const demo = manifest("demo");
    addAddon(root, "demo", exportManifest(demo));

    const [broken, loaded] = await loadAddons({ root, orchestratorVersion: VERSION });

    expect(broken).toMatchObject({ name: "broken", state: "failed", code: "import-failed" });
    expect(loaded).toEqual({ name: "demo", state: "loaded", manifest: demo, toolHandlers: {} });
  });

  it("returns the results sorted by folder name, whatever order the folders were made in", async () => {
    const root = testDir("addons");
    const made = ["delta", "alpha", "golf", "bravo", "hotel", "charlie", "foxtrot", "echo"];
    for (const name of made) addAddon(root, name, exportManifest(manifest(name)));

    expect((await loadAddons({ root, orchestratorVersion: VERSION })).map((result) => result.name)).toEqual([...made].sort());
  });

  it("fails an add-on whose manifest throws while it is checked, and still loads the others", async () => {
    const root = testDir("addons");
    const demo = manifest("demo");
    addAddon(root, "demo", exportManifest(demo));
    const { title: _title, ...rest } = manifest("getter");
    addAddon(root, "getter", `export default { ...${JSON.stringify(rest)}, get title(): string { throw new Error("the title could not be computed"); } };\n`);

    expect(await loadAddons({ root, orchestratorVersion: VERSION })).toEqual([
      { name: "demo", state: "loaded", manifest: demo, toolHandlers: {} },
      { name: "getter", state: "failed", code: "import-failed", error: "the title could not be computed" },
    ]);
  });

  it("fails an add-on that throws a value with no text form, and still loads the others", async () => {
    const root = testDir("addons");
    const demo = manifest("demo");
    addAddon(root, "demo", exportManifest(demo));
    const { title: _title, ...rest } = manifest("textless");
    addAddon(root, "textless", `export default { ...${JSON.stringify(rest)}, get title(): string { throw Object.create(null); } };\n`);

    expect(await loadAddons({ root, orchestratorVersion: VERSION })).toEqual([
      { name: "demo", state: "loaded", manifest: demo, toolHandlers: {} },
      { name: "textless", state: "failed", code: "import-failed", error: "it threw a value with no text form" },
    ]);
  });

  it.each([
    ["an object with no prototype", Object.create(null) as unknown, "it threw a value with no text form"],
    ["a string", "the add-on threw a string", "the add-on threw a string"],
    ["an error whose message is not text", Object.assign(new Error(), { message: 1n }) as unknown, "1"],
  ])("reports an import that rejects with %s by its text", async (_label, thrown, error) => {
    const root = testDir("addons");
    addAddon(root, "thrower", "");
    const importFn = (): Promise<unknown> => Promise.reject(thrown);

    expect(await loadAddons({ root, orchestratorVersion: VERSION, importFn })).toEqual([{ name: "thrower", state: "failed", code: "import-failed", error }]);
  });

  describe("an import that never finishes", () => {
    /** A root with a valid add-on and one whose import never settles, imported through an importFn that touches no timer of its own. */
    function hangingRoot(): { root: string; demo: Record<string, unknown>; importFn: (url: string) => Promise<unknown> } {
      const root = testDir("addons");
      const demo = manifest("demo");
      addAddon(root, "demo", "");
      addAddon(root, "hangs", "");
      const importFn = (url: string): Promise<unknown> => (folderOf(url) === "hangs" ? new Promise(() => {}) : Promise.resolve({ default: demo }));
      return { root, demo, importFn };
    }

    /**
     * Settles `load` by fake time alone: unsettled one millisecond before `limitMs`, settled at it.
     * The limit is counted in 30 ticks, so each limit here is a multiple of 30 milliseconds and its last tick lands on it exactly.
     */
    async function settleAtLimit(load: Promise<AddonLoadResult[]>, limitMs: number): Promise<AddonLoadResult[]> {
      let results: AddonLoadResult[] | undefined;
      void load.then((value) => {
        results = value;
      });
      await vi.advanceTimersByTimeAsync(limitMs - 1);
      expect(results).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(results).toBeDefined();
      return results ?? [];
    }

    it("fails the hung add-on as import-failed at the time limit given, and loads the others", async () => {
      vi.useFakeTimers();
      const { root, demo, importFn } = hangingRoot();

      expect(await settleAtLimit(loadAddons({ root, orchestratorVersion: VERSION, importFn, importTimeLimitMs: 6_000 }), 6_000)).toEqual([
        { name: "demo", state: "loaded", manifest: demo, toolHandlers: {} },
        { name: "hangs", state: "failed", code: "import-failed", error: "did not finish importing within 6000 ms" },
      ]);
    });

    it("counts the limit in 30 firings, and leaves no timer behind", async () => {
      vi.useFakeTimers();
      const { root, importFn } = hangingRoot();
      let results: AddonLoadResult[] | undefined;
      void loadAddons({ root, orchestratorVersion: VERSION, importFn }).then((value) => {
        results = value;
      });

      for (let firing = 1; firing < 30; firing += 1) await vi.advanceTimersToNextTimerAsync();
      expect(results).toBeUndefined();
      await vi.advanceTimersToNextTimerAsync();

      expect(results?.find((result) => result.name === "hangs")).toMatchObject({ state: "failed", code: "import-failed" });
      expect(vi.getTimerCount()).toBe(0);
    });

    it("fails two hung add-ons at the same limit, since they load side by side", async () => {
      vi.useFakeTimers();
      const root = testDir("addons");
      addAddon(root, "first", "");
      addAddon(root, "second", "");
      const importFn = (): Promise<unknown> => new Promise(() => {});

      expect(await settleAtLimit(loadAddons({ root, orchestratorVersion: VERSION, importFn, importTimeLimitMs: 6_000 }), 6_000)).toEqual([
        { name: "first", state: "failed", code: "import-failed", error: "did not finish importing within 6000 ms" },
        { name: "second", state: "failed", code: "import-failed", error: "did not finish importing within 6000 ms" },
      ]);
    });

    it("does not fail an add-on for the time another one held the thread", async () => {
      const root = testDir("addons");
      const blocker = manifest("blocker");
      const waiter = manifest("waiter");
      addAddon(root, "blocker", "");
      addAddon(root, "waiter", "");
      // Each evaluates in a later turn of the event loop, as a real import does: the blocker holds the thread for over three limits, and only then does the waiter start its short wait.
      const importFn = (url: string): Promise<unknown> =>
        new Promise((resolve) =>
          setImmediate(() => {
            if (folderOf(url) === "waiter") {
              setTimeout(() => resolve({ default: waiter }), 1);
              return;
            }
            const end = Date.now() + 100;
            while (Date.now() < end) {
              // Holds the thread, as a module's busy top-level code does.
            }
            resolve({ default: blocker });
          }),
        );

      expect(await loadAddons({ root, orchestratorVersion: VERSION, importFn, importTimeLimitMs: 30 })).toEqual([
        { name: "blocker", state: "loaded", manifest: blocker, toolHandlers: {} },
        { name: "waiter", state: "loaded", manifest: waiter, toolHandlers: {} },
      ]);
    });

    it("waits ADDON_IMPORT_TIME_LIMIT_MS when no time limit is given", async () => {
      vi.useFakeTimers();
      const { root, importFn } = hangingRoot();

      const results = await settleAtLimit(loadAddons({ root, orchestratorVersion: VERSION, importFn }), ADDON_IMPORT_TIME_LIMIT_MS);

      expect(results.find((result) => result.name === "hangs")).toEqual({
        name: "hangs",
        state: "failed",
        code: "import-failed",
        error: `did not finish importing within ${ADDON_IMPORT_TIME_LIMIT_MS} ms`,
      });
    });
  });

  it("keeps the 30-second import limit the design settled", () => {
    expect(ADDON_IMPORT_TIME_LIMIT_MS).toBe(30_000);
  });

  it("checks the major against the package's own version when none is given", async () => {
    const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
    const major = Number.parseInt(version, 10);
    const root = testDir("addons");
    const current = manifest("current", { orchestratorMajor: major });
    addAddon(root, "current", exportManifest(current));
    const next = manifest("next", { orchestratorMajor: major + 1 });
    addAddon(root, "next", exportManifest(next));

    expect(await loadAddons({ root })).toEqual([
      { name: "current", state: "loaded", manifest: current, toolHandlers: {} },
      { name: "next", state: "failed", code: "wrong-major", error: `built for orchestrator major ${major + 1}, and this orchestrator is major ${major}`, id: next.id },
    ]);
  });

  it("loads every add-on in the repository's own tree, with the tool doors' own checks and the endpoint's own builder", async () => {
    const { buildAddonTool, isReservedToolName } = await import("../restate/tools.js");
    const failed = (await loadAddons({ isReservedToolName, buildAddonTool, buildEndpointHandler: realBuild })).filter((result) => result.state === "failed");

    expect(failed).toEqual([]);
  });
});

// AII-2376: each row of the body's state table for a manifest's tools, one case per row.
describe("an add-on's tools", () => {
  it("loads a manifest with no tools field as before", async () => {
    const root = testDir("addons");
    const demo = manifest("demo");
    addAddon(root, "demo", exportManifest(demo));

    expect(await loadAddons({ root, orchestratorVersion: VERSION, buildAddonTool: standInBuild, isReservedToolName: () => true })).toEqual([{ name: "demo", state: "loaded", manifest: demo, toolHandlers: {} }]);
  });

  it("fails each misnamed tool as invalid-manifest, naming every one, with the add-on's id", async () => {
    const root = testDir("addons");
    const demo = manifest("demo");
    const sixtyFive = `demo_${"a".repeat(60)}`;
    addAddon(root, "demo", exportManifestWithTools(demo, {
      other_status: TOOL_SOURCE,
      demo_: TOOL_SOURCE,
      demo_Status: TOOL_SOURCE,
      demostatus: TOOL_SOURCE,
      [sixtyFive]: TOOL_SOURCE,
    }));
    const misnamed = "is not named demo_ followed by lowercase letters, digits and underscores";

    expect(await loadAddons({ root, orchestratorVersion: VERSION, buildAddonTool: standInBuild })).toEqual([{
      name: "demo",
      state: "failed",
      code: "invalid-manifest",
      error: [
        ...["other_status", "demo_", "demo_Status", "demostatus"].map((toolName) => `tools.${toolName}: ${misnamed}`),
        `tools.${sixtyFive}: is longer than 64 characters`,
      ].join("; "),
      id: demo.id,
    }]);
  });

  it("loads names the tool doors accept: up to 64 characters, of lowercase letters, digits and underscores", async () => {
    const root = testDir("addons");
    const demo = manifest("demo");
    const sixtyFour = `demo_${"a".repeat(59)}`;
    addAddon(root, "demo", exportManifestWithTools(demo, { [sixtyFour]: TOOL_SOURCE, demo_az_09: TOOL_SOURCE }));

    const [result] = await loadAddons({ root, orchestratorVersion: VERSION, buildAddonTool: standInBuild, isReservedToolName: () => false });

    expect(result.state === "loaded" && Object.keys(result.manifest.tools ?? {})).toEqual([sixtyFour, "demo_az_09"]);
    expect(TOOL_NAME_SHAPE.test(sixtyFour)).toBe(true);
    expect(TOOL_NAME_SHAPE.test("demo_az_09")).toBe(true);
    expect(TOOL_NAME_SHAPE.test(`${sixtyFour}a`)).toBe(false);
  });

  it("fails a tool that throws while it is checked as import-failed, with the add-on's id", async () => {
    const root = testDir("addons");
    const demo = manifest("demo");
    addAddon(root, "demo", exportManifestWithTools(demo, { demo_status: '{ options: { description: "d" }, get handler() { throw new Error("getter boom"); } }' }));

    expect(await loadAddons({ root, orchestratorVersion: VERSION, buildAddonTool: standInBuild, isReservedToolName: () => false })).toEqual([
      { name: "demo", state: "failed", code: "import-failed", error: "getter boom", id: demo.id },
    ]);
  });

  it("fails an add-on with tools as tool-conflict when the loader is not told which names the tool doors answer", async () => {
    const root = testDir("addons");
    const demo = manifest("demo");
    addAddon(root, "demo", exportManifestWithTools(demo, { demo_status: TOOL_SOURCE }));

    expect(await loadAddons({ root, orchestratorVersion: VERSION, buildAddonTool: standInBuild })).toEqual([{
      name: "demo",
      state: "failed",
      code: "tool-conflict",
      error: "add-on tools (orchestrator fault): cannot be checked against the tool names the orchestrator already serves, since the orchestrator loaded its add-ons without those names",
      id: demo.id,
    }]);
  });

  it("fails an add-on with tools as invalid-manifest when the loader is not given the builder", async () => {
    const root = testDir("addons");
    const demo = manifest("demo");
    addAddon(root, "demo", exportManifestWithTools(demo, { demo_status: TOOL_SOURCE }));

    expect(await loadAddons({ root, orchestratorVersion: VERSION, isReservedToolName: () => false })).toEqual([{
      name: "demo",
      state: "failed",
      code: "invalid-manifest",
      error: "add-on tools (orchestrator fault): cannot be built, since the orchestrator loaded its add-ons without its add-on tool builder",
      id: demo.id,
    }]);
  });

  it("fails a tool the builder cannot build as invalid-manifest naming it, with the add-on's id", async () => {
    const root = testDir("addons");
    const demo = manifest("demo");
    addAddon(root, "demo", exportManifestWithTools(demo, {
      demo_status: TOOL_SOURCE,
      demo_broken: '{ options: { description: "unbuildable" }, handler: async () => ({ content: [] }) }',
    }));
    const buildAddonTool = (addonId: string, declared: unknown): unknown => {
      if ((declared as { options: { description: string } }).options.description === "unbuildable") throw new Error("its input schema cannot be converted to JSON Schema");
      return standInBuild(addonId, declared);
    };

    expect(await loadAddons({ root, orchestratorVersion: VERSION, isReservedToolName: () => false, buildAddonTool })).toEqual([{
      name: "demo",
      state: "failed",
      code: "invalid-manifest",
      error: "tools.demo_broken: cannot be built from its declaration (its input schema cannot be converted to JSON Schema)",
      id: demo.id,
    }]);
  });

  it("fails a tool not declared with addonTool() as invalid-manifest naming it, a tool() handler and AII-2376's { addonId, handler } shape included", async () => {
    const root = testDir("addons");
    const demo = manifest("demo");
    addAddon(root, "demo", exportManifestWithTools(demo, {
      demo_plain: '"a string"',
      demo_handler: "async () => ({ content: [] })",
      demo_nooptions: "{ handler: async () => ({ content: [] }) }",
      demo_nohandler: '{ options: { description: "d" } }',
      demo_built: `{ addonId: ${JSON.stringify(demo.id)}, handler: async () => ({ content: [] }) }`,
    }));

    expect(await loadAddons({ root, orchestratorVersion: VERSION, buildAddonTool: standInBuild })).toEqual([{
      name: "demo",
      state: "failed",
      code: "invalid-manifest",
      error: [
        "tools.demo_plain: must be declared with addonTool()",
        "tools.demo_handler: must be declared with addonTool()",
        "tools.demo_nooptions.options: must be the tool's options, as addonTool() takes them",
        "tools.demo_nohandler.handler: must be the tool's handler, as addonTool() takes it",
        "tools.demo_built.options: must be the tool's options, as addonTool() takes them",
        "tools.demo_built: must be declared with addonTool()",
      ].join("; "),
      id: demo.id,
    }]);
  });

  it("fails a tool whose name the tool doors already answer as tool-conflict, naming every one, with the add-on's id, and builds none of its tools", async () => {
    const root = testDir("addons");
    const demo = manifest("demo");
    addAddon(root, "demo", exportManifestWithTools(demo, {
      demo_status: TOOL_SOURCE,
      demo_taken: TOOL_SOURCE,
      demo_also_taken: TOOL_SOURCE,
    }));
    const asked: string[] = [];
    const isReservedToolName = (toolName: string): boolean => {
      asked.push(toolName);
      return toolName.endsWith("taken");
    };
    const buildAddonTool = vi.fn(standInBuild);

    expect(await loadAddons({ root, orchestratorVersion: VERSION, buildAddonTool, isReservedToolName })).toEqual([{
      name: "demo",
      state: "failed",
      code: "tool-conflict",
      error: "tools.demo_taken: is a name the tool doors already answer; tools.demo_also_taken: is a name the tool doors already answer",
      id: demo.id,
    }]);
    expect(asked).toEqual(["demo_status", "demo_taken", "demo_also_taken"]);
    expect(buildAddonTool).not.toHaveBeenCalled();
  });

  it("reports a tool not declared with addonTool() before a conflict, as invalid-manifest", async () => {
    const root = testDir("addons");
    const demo = manifest("demo");
    addAddon(root, "demo", exportManifestWithTools(demo, { demo_taken: TOOL_SOURCE, demo_plain: '"a string"' }));

    expect(await loadAddons({ root, orchestratorVersion: VERSION, buildAddonTool: standInBuild, isReservedToolName: (toolName) => toolName === "demo_taken" })).toEqual([{
      name: "demo",
      state: "failed",
      code: "invalid-manifest",
      error: "tools.demo_plain: must be declared with addonTool()",
      id: demo.id,
    }]);
  });

  it("builds each valid tool for the add-on's id, and keeps the manifest as the add-on declared it", async () => {
    const root = testDir("addons");
    const demo = manifest("demo");
    addAddon(root, "demo", exportManifestWithTools(demo, { demo_status: TOOL_SOURCE, demo_start_release: TOOL_SOURCE }));

    const [result] = await loadAddons({ root, orchestratorVersion: VERSION, buildAddonTool: standInBuild, isReservedToolName: () => false });

    const declared = { options: { description: "d" }, handler: expect.any(Function) };
    expect(result).toEqual({
      name: "demo",
      state: "loaded",
      manifest: { ...demo, tools: { demo_status: declared, demo_start_release: declared } },
      toolHandlers: {
        demo_status: { builtFor: demo.id, declared },
        demo_start_release: { builtFor: demo.id, declared },
      },
    });
  });
});

// AII-2378: each row of the body's state table for a manifest's services, one case per row, then the checks the build adds.
describe("an add-on's services", () => {
  const options = { orchestratorVersion: VERSION, isReservedToolName: () => false, buildAddonTool: standInBuild };

  it("loads a manifest with no services field, or an empty list, as before, and builds no endpoint", async () => {
    const none = manifest("none");
    const empty = manifest("empty", { services: [] });
    const buildEndpointHandler = vi.fn(realBuild);

    expect(await loadAddons({ ...options, ...rootOf({ empty, none }), buildEndpointHandler })).toEqual([
      { name: "empty", state: "loaded", manifest: empty, toolHandlers: {} },
      { name: "none", state: "loaded", manifest: none, toolHandlers: {} },
    ]);
    expect(buildEndpointHandler).not.toHaveBeenCalled();
  });

  it("fails each service that is not an object with a string name as invalid-manifest, naming its position, with the add-on's id", async () => {
    const release = manifest("release", { services: [gate("addonReleaseGate"), "addonReleaseText", null, { handlers: {} }, { name: 7 }] });
    const buildEndpointHandler = vi.fn(realBuild);

    expect(await loadAddons({ ...options, ...rootOf({ release }), buildEndpointHandler })).toEqual([{
      name: "release",
      state: "failed",
      code: "invalid-manifest",
      error: [
        "services.1: Invalid input: expected object, received string",
        "services.2: Invalid input: expected object, received null",
        "services.3.name: Invalid input: expected string, received undefined",
        "services.4.name: Invalid input: expected string, received number",
      ].join("; "),
      id: release.id,
    }]);
    expect(buildEndpointHandler).not.toHaveBeenCalled();
  });

  it("fails each service whose name breaks the rule as invalid-manifest, naming the service, with the add-on's id", async () => {
    const misnamed = ["releaseGate", "addonRelease_gate", "addonReleasegate", "addonRelease", "addonRelease9", "addonOtherGate", "AddonReleaseGate", "addonReleaseGate_2", "myaddonReleaseGate"];
    const release = manifest("release", { services: misnamed.map(gate) });
    const rule = "is not named addonRelease followed by an upper case letter, then letters and digits";

    expect(await loadAddons({ ...options, ...rootOf({ release }), buildEndpointHandler: realBuild })).toEqual([{
      name: "release",
      state: "failed",
      code: "invalid-manifest",
      error: misnamed.map((name, position) => `services.${position}.name: ${JSON.stringify(name)} ${rule}`).join("; "),
      id: release.id,
    }]);
  });

  it("ends the add-on's name at the first upper case letter, so a shorter add-on cannot take a longer one's service", async () => {
    // For the add-on rel, "addonReleaseGate" is "addonRel" followed by a lowercase letter, which breaks the rule, so rel and release never name one service.
    const rel = manifest("rel", { services: [gate("addonRelEase"), gate("addonReleaseGate")] });
    const release = manifest("release", { services: [gate("addonReleaseGate")] });

    const [relResult, releaseResult] = await loadAddons({ ...options, ...rootOf({ rel, release }), buildEndpointHandler: realBuild });

    expect(relResult).toEqual({
      name: "rel",
      state: "failed",
      code: "invalid-manifest",
      error: 'services.1.name: "addonReleaseGate" is not named addonRel followed by an upper case letter, then letters and digits',
      id: rel.id,
    });
    expect(releaseResult).toMatchObject({ name: "release", state: "loaded" });
  });

  it("fails two services with one name as invalid-manifest, since the endpoint build refuses them, and loads the add-on beside it", async () => {
    const twice = manifest("twice", { services: [gate("addonTwiceGate"), gate("addonTwiceRecord"), gate("addonTwiceGate")] });
    const release = manifest("release", { services: [gate("addonReleaseGate")] });

    const [releaseResult, twiceResult] = await loadAddons({ ...options, ...rootOf({ release, twice }), buildEndpointHandler: realBuild });

    expect(twiceResult).toEqual({
      name: "twice",
      state: "failed",
      code: "invalid-manifest",
      error: "services: cannot be built into a Restate endpoint (two services are named addonTwiceGate, and an endpoint serves one service per name)",
      id: twice.id,
    });
    expect(releaseResult).toMatchObject({ name: "release", state: "loaded", endpointHandler: expect.any(Function) });
  });

  it("fails a service that throws while it is checked as import-failed, with the add-on's id", async () => {
    const release = manifest("release", { services: [{ get name(): string { throw new Error("the name could not be computed"); } }] });

    expect(await loadAddons({ ...options, ...rootOf({ release }), buildEndpointHandler: realBuild })).toEqual([
      { name: "release", state: "failed", code: "import-failed", error: "the name could not be computed", id: release.id },
    ]);
  });

  it("fails an add-on with services as invalid-manifest when the loader is not given the endpoint builder", async () => {
    const release = manifest("release", { services: [gate("addonReleaseGate")] });

    expect(await loadAddons({ ...options, ...rootOf({ release }) })).toEqual([{
      name: "release",
      state: "failed",
      code: "invalid-manifest",
      error: "add-on services (orchestrator fault): cannot be built, since the orchestrator loaded its add-ons without its Restate endpoint builder",
      id: release.id,
    }]);
  });

  it("fails services the SDK refuses to build as invalid-manifest with the SDK's text, with the add-on's id, and loads the add-on beside it", async () => {
    const plain = manifest("plain", { services: [{ name: "addonPlainGate" }] });
    const release = manifest("release", { services: [gate("addonReleaseGate")] });

    const [plainResult, releaseResult] = await loadAddons({ ...options, ...rootOf({ plain, release }), buildEndpointHandler: realBuild });

    expect(plainResult).toEqual({
      name: "plain",
      state: "failed",
      code: "invalid-manifest",
      error: "services: cannot be built into a Restate endpoint (cannot bind addonPlainGate, can only bind a service or a virtual object or a workflow definition)",
      id: plain.id,
    });
    expect(releaseResult).toMatchObject({ name: "release", state: "loaded", endpointHandler: expect.any(Function) });
  });

  it("builds a loaded add-on's services into one endpoint, from copies of the definitions it declared, in their order, and keeps the endpoint handler on its result", async () => {
    const services = [gate("addonReleaseGate"), restate.service({ name: "addonReleaseNotes", handlers: { draft: async () => "notes" } })];
    const release = manifest("release", { services });
    // A request handler, as startup's builder returns, kept to check the result holds this one.
    const endpointHandler = (): void => {};
    const buildEndpointHandler = vi.fn((_services: readonly unknown[]): unknown => endpointHandler);

    expect(await loadAddons({ ...options, ...rootOf({ release }), buildEndpointHandler })).toEqual([
      { name: "release", state: "loaded", manifest: release, toolHandlers: {}, endpointHandler, serviceNames: ["addonReleaseGate", "addonReleaseNotes"] },
    ]);
    expect(buildEndpointHandler).toHaveBeenCalledTimes(1);
    expect(buildEndpointHandler.mock.calls[0][0]).toEqual(services);
  });

  it("builds and names each service under the name its rule checked, even when a getter would answer another name on a later read", async () => {
    let reads = 0;
    const shifting = { ...gate("addonReleaseGate"), get name(): string { reads += 1; return reads === 1 ? "addonReleaseGate" : "addonOtherGate"; } };
    const release = manifest("release", { services: [shifting] });
    const buildEndpointHandler = vi.fn(realBuild);

    const [result] = await loadAddons({ ...options, ...rootOf({ release }), buildEndpointHandler });

    expect(result).toMatchObject({ name: "release", state: "loaded", endpointHandler: expect.any(Function), serviceNames: ["addonReleaseGate"] });
    expect((buildEndpointHandler.mock.calls[0][0][0] as { name: string }).name).toBe("addonReleaseGate");
    // The manifest keeps the object as declared, so a later read of it answers the other name, which is why the record reads `serviceNames`.
    expect(result.state === "loaded" && (result.manifest.services?.[0] as { name: string }).name).toBe("addonOtherGate");
  });

  it("builds no endpoint for an add-on whose tools conflict, since it builds only once every check has passed", async () => {
    const release = manifest("release", { services: [gate("addonReleaseGate")], tools: { release_status: { options: { description: "d" }, handler: async () => ({ content: [] }) } } });
    const buildEndpointHandler = vi.fn(realBuild);

    expect(await loadAddons({ ...options, ...rootOf({ release }), isReservedToolName: () => true, buildEndpointHandler })).toEqual([{
      name: "release",
      state: "failed",
      code: "tool-conflict",
      error: "tools.release_status: is a name the tool doors already answer",
      id: release.id,
    }]);
    expect(buildEndpointHandler).not.toHaveBeenCalled();
  });
});

describe("an add-on's tables", () => {
  const options = { orchestratorVersion: VERSION, isReservedToolName: () => false, buildAddonTool: standInBuild, buildEndpointHandler: realBuild };
  const RELEASE_ID = "3f9a2c1e-9b7d-4e2a-8c1f-0d3b5a7e9c2f";
  const RELEASE_HEX = "3f9a2c1e9b7d4e2a8c1f0d3b5a7e9c2f";
  const OTHER_ID = "8b1c4d2e-6f7a-4b3c-9d0e-1f2a3b4c5d6e";
  /** The release add-on's manifest, with the fixed id its table names carry. */
  const releaseManifest = (overrides: Record<string, unknown> = {}): Record<string, unknown> => manifest("release", { id: RELEASE_ID, ...overrides });
  const table = (name: string): string => addonTableName(RELEASE_ID, name);
  const rule = `is not named addon_${RELEASE_HEX}_ followed by lowercase letters, digits and underscores, as addonTableName builds it`;

  it("names a table addon_, then its add-on's id without the hyphens, then the table", () => {
    expect(addonTableName(RELEASE_ID, "settings")).toBe("addon_3f9a2c1e9b7d4e2a8c1f0d3b5a7e9c2f_settings");
  });

  it("loads a manifest with no tables field, or an empty record, as before", async () => {
    const none = manifest("none");
    const empty = manifest("empty", { tables: {} });

    expect(await loadAddons({ ...options, ...rootOf({ empty, none }) })).toEqual([
      { name: "empty", state: "loaded", manifest: empty, toolHandlers: {} },
      { name: "none", state: "loaded", manifest: none, toolHandlers: {} },
    ]);
  });

  it("loads valid tables, and runs none of their inits", async () => {
    const settings = vi.fn();
    const record = vi.fn();
    const release = releaseManifest({ tables: { [table("settings")]: settings, [table("record_2")]: record, [table("_x")]: record } });

    expect(await loadAddons({ ...options, ...rootOf({ release }) })).toEqual([{ name: "release", state: "loaded", manifest: release, toolHandlers: {} }]);
    expect(settings).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it("fails each table whose name breaks the rule as invalid-manifest, naming the table, with the add-on's id, a table named by the add-on's name or by its id as written among them", async () => {
    const misnamed = [
      "release_settings",
      "addon_release_settings",
      `addon_${RELEASE_ID}_settings`,
      `addon_${RELEASE_HEX}`,
      `addon_${RELEASE_HEX}_`,
      `addon_${RELEASE_HEX}0_settings`,
      `addon_${RELEASE_HEX.toUpperCase()}_settings`,
      `addon_${RELEASE_HEX}_Settings`,
      `addon_${RELEASE_HEX}_set-tings`,
      `Addon_${RELEASE_HEX}_settings`,
      `my_addon_${RELEASE_HEX}_settings`,
    ];
    const release = releaseManifest({ tables: Object.fromEntries(misnamed.map((name) => [name, () => {}])) });

    expect(await loadAddons({ ...options, ...rootOf({ release }) })).toEqual([{
      name: "release",
      state: "failed",
      code: "invalid-manifest",
      error: misnamed.map((name) => `tables.${name}: ${rule}`).join("; "),
      id: RELEASE_ID,
    }]);
  });

  it("names a table only by its own add-on's id, so one add-on cannot declare another's table", async () => {
    const other = manifest("other", { id: OTHER_ID, tables: { [addonTableName(OTHER_ID, "settings")]: () => {}, [table("settings")]: () => {} } });
    const release = releaseManifest({ tables: { [table("settings")]: () => {} } });

    const [otherResult, releaseResult] = await loadAddons({ ...options, ...rootOf({ other, release }) });

    expect(otherResult).toEqual({
      name: "other",
      state: "failed",
      code: "invalid-manifest",
      error: `tables.${table("settings")}: is not named addon_8b1c4d2e6f7a4b3c9d0e1f2a3b4c5d6e_ followed by lowercase letters, digits and underscores, as addonTableName builds it`,
      id: OTHER_ID,
    });
    expect(releaseResult).toMatchObject({ name: "release", state: "loaded" });
  });

  it("loads the same table name under a renamed add-on, since the rule reads only the add-on's id", async () => {
    const tables = { [table("settings")]: () => {} };

    expect(await loadAddons({ ...options, ...rootOf({ release: releaseManifest({ tables }) }) })).toMatchObject([{ name: "release", state: "loaded" }]);
    expect(await loadAddons({ ...options, ...rootOf({ releases: manifest("releases", { id: RELEASE_ID, tables }) }) })).toMatchObject([{ name: "releases", state: "loaded" }]);
  });

  it("fails each table whose init is not a function as invalid-manifest, naming the table, with the add-on's id", async () => {
    const release = releaseManifest({ tables: { [table("a")]: `CREATE TABLE ${table("a")} (id TEXT)`, [table("b")]: null, [table("c")]: {}, [table("d")]: () => {} } });

    expect(await loadAddons({ ...options, ...rootOf({ release }) })).toEqual([{
      name: "release",
      state: "failed",
      code: "invalid-manifest",
      error: ["a", "b", "c"].map((name) => `tables.${table(name)}: must be the table's init function`).join("; "),
      id: RELEASE_ID,
    }]);
  });

  it("fails a table whose init throws when it is read as import-failed, as any manifest field that throws before the manifest is read, and loads the add-on beside it", async () => {
    // The manifest's own parse reads each init, so the throw comes before the id is known.
    const broken = manifest("broken", { tables: { get addon_broken_settings(): () => void { throw new Error("the init could not be found"); } } });
    const release = releaseManifest({ tables: { [table("settings")]: () => {} } });

    expect(await loadAddons({ ...options, ...rootOf({ broken, release }) })).toEqual([
      { name: "broken", state: "failed", code: "import-failed", error: "the init could not be found" },
      { name: "release", state: "loaded", manifest: release, toolHandlers: {} },
    ]);
  });

  it("keeps each init the manifest's own parse read, even when a getter would answer another on a second read", async () => {
    const first = (): void => {};
    let reads = 0;
    const tables = { get [table("settings")](): () => void { reads += 1; return reads === 1 ? first : () => {}; } };

    const [result] = await loadAddons({ ...options, ...rootOf({ release: releaseManifest({ tables }) }) });

    expect(result.state === "loaded" && result.manifest.tables?.[table("settings")]).toBe(first);
    expect(reads).toBe(1);
  });

  it("reports the faults of its tools, services and tables together, in one load, before any tool conflict", async () => {
    const release = releaseManifest({
      tools: { other_status: { options: { description: "d" }, handler: async () => ({ content: [] }) } },
      services: [gate("releaseGate")],
      tables: { release_settings: () => {} },
    });

    expect(await loadAddons({ ...options, ...rootOf({ release }), isReservedToolName: () => true })).toEqual([{
      name: "release",
      state: "failed",
      code: "invalid-manifest",
      error: [
        "tools.other_status: is not named release_ followed by lowercase letters, digits and underscores",
        'services.0.name: "releaseGate" is not named addonRelease followed by an upper case letter, then letters and digits',
        `tables.release_settings: ${rule}`,
      ].join("; "),
      id: release.id,
    }]);
  });

  it("builds no endpoint for an add-on whose tables break the rule, since it builds only once every check has passed", async () => {
    const release = releaseManifest({ services: [gate("addonReleaseGate")], tables: { release_settings: () => {} } });
    const buildEndpointHandler = vi.fn(realBuild);

    expect(await loadAddons({ ...options, ...rootOf({ release }), buildEndpointHandler })).toEqual([{
      name: "release",
      state: "failed",
      code: "invalid-manifest",
      error: `tables.release_settings: ${rule}`,
      id: release.id,
    }]);
    expect(buildEndpointHandler).not.toHaveBeenCalled();
  });
});
