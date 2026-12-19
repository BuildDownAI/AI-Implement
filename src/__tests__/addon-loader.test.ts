import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ADDON_IMPORT_TIME_LIMIT_MS, loadAddons, type AddonLoadResult, type AddonManifest } from "../addon-loader.js";
import { testDir } from "./helpers/test-dir.js";

const VERSION = "2.0.1";

afterEach(() => {
  vi.useRealTimers();
});

/** A manifest as an add-on's author writes it, with a fresh id unless the test gives one. Overrides may make it invalid, so they are not typed. */
function manifest(name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const valid: AddonManifest = { id: randomUUID(), name, title: `The ${name} add-on`, description: "Does one thing.", orchestratorMajor: 2 };
  return { ...valid, ...overrides };
}

function addAddon(root: string, folder: string, source: string, file = "addon.ts"): void {
  mkdirSync(join(root, folder), { recursive: true });
  writeFileSync(join(root, folder, file), source);
}

function exportManifest(value: Record<string, unknown>): string {
  return `export default ${JSON.stringify(value)};\n`;
}

/** The add-on's folder name, from the `addon.js` URL the loader imports. */
function folderOf(url: string): string {
  return new URL(url).pathname.split("/").at(-2) ?? "";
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

    expect(await loadAddons({ root, orchestratorVersion: VERSION })).toEqual([{ name: "demo", state: "loaded", manifest: demo }]);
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
    addAddon(root, "badid", exportManifest(manifest("badid", { id: randomUUID().toUpperCase() })));
    addAddon(root, "badname", exportManifest(manifest("badname", { name: "bad-name" })));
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
      { name: "nodefault", state: "failed", code: "invalid-manifest", error: "addon.ts has no default export" },
      { name: "notitle", state: "failed", code: "invalid-manifest", error: expect.stringMatching(/^title: /) },
      { name: "typo", state: "failed", code: "invalid-manifest", error: 'manifest: Unrecognized key: "orchestrator_major"' },
    ]);
  });

  it("fails a manifest whose name differs from its folder as name-mismatch, naming both", async () => {
    const root = testDir("addons");
    addAddon(root, "demo", exportManifest(manifest("other")));

    expect(await loadAddons({ root, orchestratorVersion: VERSION })).toEqual([
      { name: "demo", state: "failed", code: "name-mismatch", error: 'the manifest\'s name is "other" and its folder is "demo"' },
    ]);
  });

  it("fails a manifest built for another major as wrong-major, naming both majors", async () => {
    const root = testDir("addons");
    addAddon(root, "oldmajor", exportManifest(manifest("oldmajor", { orchestratorMajor: 1 })));

    expect(await loadAddons({ root, orchestratorVersion: VERSION })).toEqual([
      { name: "oldmajor", state: "failed", code: "wrong-major", error: "built for orchestrator major 1, and this orchestrator is major 2" },
    ]);
  });

  it("fails both of two folders whose manifests give one id as duplicate-id, each naming the other", async () => {
    const root = testDir("addons");
    const id = randomUUID();
    addAddon(root, "copy", exportManifest(manifest("copy", { id })));
    addAddon(root, "demo", exportManifest(manifest("demo", { id })));

    expect(await loadAddons({ root, orchestratorVersion: VERSION })).toEqual([
      { name: "copy", state: "failed", code: "duplicate-id", error: `its id ${id} is also the id of demo` },
      { name: "demo", state: "failed", code: "duplicate-id", error: `its id ${id} is also the id of copy` },
    ]);
  });

  it("loads a valid manifest written in TypeScript", async () => {
    const root = testDir("addons");
    const demo = manifest("demo");
    const { orchestratorMajor, ...rest } = demo;
    addAddon(root, "demo", `const major: number = ${String(orchestratorMajor)};\nexport default { ...${JSON.stringify(rest)}, orchestratorMajor: major };\n`);

    expect(await loadAddons({ root, orchestratorVersion: VERSION })).toEqual([{ name: "demo", state: "loaded", manifest: demo }]);
  });

  it("loads a valid add-on beside a failing one in the same call", async () => {
    const root = testDir("addons");
    addAddon(root, "broken", 'import "./missing.js";\nexport default {};\n');
    const demo = manifest("demo");
    addAddon(root, "demo", exportManifest(demo));

    const [broken, loaded] = await loadAddons({ root, orchestratorVersion: VERSION });

    expect(broken).toMatchObject({ name: "broken", state: "failed", code: "import-failed" });
    expect(loaded).toEqual({ name: "demo", state: "loaded", manifest: demo });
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
      { name: "demo", state: "loaded", manifest: demo },
      { name: "getter", state: "failed", code: "import-failed", error: "the title could not be computed" },
    ]);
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

    /** Settles `load` by fake time alone: unsettled one millisecond before `limitMs`, settled at it. */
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

      expect(await settleAtLimit(loadAddons({ root, orchestratorVersion: VERSION, importFn, importTimeLimitMs: 5_000 }), 5_000)).toEqual([
        { name: "demo", state: "loaded", manifest: demo },
        { name: "hangs", state: "failed", code: "import-failed", error: "did not finish importing within 5000 ms" },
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

  it("checks the major against the package's own version when none is given", async () => {
    const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
    const major = Number.parseInt(version, 10);
    const root = testDir("addons");
    const current = manifest("current", { orchestratorMajor: major });
    addAddon(root, "current", exportManifest(current));
    addAddon(root, "next", exportManifest(manifest("next", { orchestratorMajor: major + 1 })));

    expect(await loadAddons({ root })).toEqual([
      { name: "current", state: "loaded", manifest: current },
      { name: "next", state: "failed", code: "wrong-major", error: `built for orchestrator major ${major + 1}, and this orchestrator is major ${major}` },
    ]);
  });

  it("loads every add-on in the repository's own tree", async () => {
    const failed = (await loadAddons()).filter((result) => result.state === "failed");

    expect(failed).toEqual([]);
  });
});
