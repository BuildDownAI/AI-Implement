import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

const dockerfile = readFileSync("Dockerfile.session", "utf8");

function readArg(name: string): string {
  const match = dockerfile.match(new RegExp(`^ARG ${name}=([^\\n]+)$`, "m"));
  if (!match) throw new Error(`${name} must be pinned in Dockerfile.session`);
  return match[1].trim();
}

const FIXTURES = new URL("./fixtures/provider-errors/", import.meta.url);

// The recorder is a Node ESM script with pure helper exports.
// @ts-ignore no declaration file for the repo-local .mjs recorder module
const recorder = await import("../../scripts/record-provider-errors.mjs");
const { CASES, checkRecordings, createUtf8Decoder, versionFrom } = recorder as {
  CASES: Array<{ name: string; tool: "claude" | "codex" }>;
  checkRecordings: (
    claudeVersion: string,
    codexVersion: string,
    folders: Array<{ name: string; files: string[] }>,
  ) => string[];
  createUtf8Decoder: () => {
    write: (chunk: Uint8Array) => string;
    end: () => string;
  };
  versionFrom: (text: string) => string;
};

/** Every folder under the fixture root with its recording files. */
function readFolders(): Array<{ name: string; files: string[] }> {
  return readdirSync(FIXTURES, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({
      name: entry.name,
      files: readdirSync(new URL(`${entry.name}/`, FIXTURES))
        .filter((file) => file.endsWith(".jsonl"))
        .sort(),
    }));
}

/** The recording files one tool's cases write, as a fixture folder holds them. */
function caseFiles(tool: "claude" | "codex"): string[] {
  return CASES.filter((entry) => entry.tool === tool)
    .map((entry) => `${entry.name}.jsonl`)
    .sort();
}

/**
 * An inventory that holds exactly the pinned versions' folders. The changed-version tests use
 * this rather than the real fixture folders, so recording one of their example versions in the
 * repository later cannot make a "missing recording" assertion pass or fail by accident.
 */
function pinnedInventory(claude: string, codex: string): Array<{ name: string; files: string[] }> {
  return [
    { name: `claude-${claude}`, files: caseFiles("claude") },
    { name: `codex-exec-${codex}`, files: caseFiles("codex") },
    { name: `codex-app-server-${codex}`, files: caseFiles("codex") },
  ];
}

/** The next patch version of a pin, so a "changed" version never equals the pinned one. */
function nextPatch(version: string): string {
  const parts = version.split(".");
  const last = Number(parts[parts.length - 1]);
  if (!Number.isInteger(last)) throw new Error(`not a x.y.z version: ${version}`);
  return [...parts.slice(0, -1), String(last + 1)].join(".");
}

describe("recorded provider answers", () => {
  const claudeVersion = readArg("CLAUDE_CODE_VERSION");
  const codexVersion = readArg("CODEX_CLI_VERSION");

  it("has a recording for every case of the pinned versions", () => {
    expect(checkRecordings(claudeVersion, codexVersion, readFolders())).toEqual([]);
  });

  it("asks for a new recording when the pinned Claude Code version changes", () => {
    const changed = nextPatch(claudeVersion);
    const problems = checkRecordings(changed, codexVersion, pinnedInventory(claudeVersion, codexVersion));
    expect(problems).toEqual([`missing folder claude-${changed}: run \`npm run record:provider-errors\``]);
  });

  it("asks for a new recording when the pinned Codex version changes", () => {
    const changed = nextPatch(codexVersion);
    const problems = checkRecordings(claudeVersion, changed, pinnedInventory(claudeVersion, codexVersion));
    expect(problems).toEqual([
      `missing folder codex-exec-${changed}: run \`npm run record:provider-errors\``,
      `missing folder codex-app-server-${changed}: run \`npm run record:provider-errors\``,
    ]);
  });

  it("keeps one file per case in each folder of its tool, and no file without a case", () => {
    const folders = readFolders();
    const expected = [
      { folder: `claude-${claudeVersion}`, tool: "claude" },
      { folder: `codex-exec-${codexVersion}`, tool: "codex" },
      { folder: `codex-app-server-${codexVersion}`, tool: "codex" },
    ];
    expect(CASES.filter((entry) => entry.tool === "claude")).toHaveLength(11);
    expect(CASES.filter((entry) => entry.tool === "codex")).toHaveLength(5);
    for (const { folder, tool } of expected) {
      const actual = folders.find((entry) => entry.name === folder)?.files ?? [];
      const names = CASES.filter((entry) => entry.tool === tool)
        .map((entry) => `${entry.name}.jsonl`)
        .sort();
      expect(actual).toEqual(names);
    }
  });

  it("reads the version from a tool's --version output", () => {
    expect(versionFrom("codex-cli 0.159.2")).toBe("0.159.2");
    expect(versionFrom("2.1.293 (Claude Code)")).toBe("2.1.293");
  });

  it("decodes a multibyte character split across two chunks", () => {
    const text = "it’s fine — really";
    const bytes = Buffer.from(text, "utf8");
    // The first byte of the right single quote (U+2019), which is three bytes long.
    const split = bytes.indexOf(0xe2) + 1;
    expect(split).toBeGreaterThan(0);
    const decoder = createUtf8Decoder();
    expect(decoder.write(bytes.subarray(0, split)) + decoder.write(bytes.subarray(split))).toBe(text);
    expect(decoder.end()).toBe("");
  });

  it("decodes a multibyte character split one byte per chunk", () => {
    const text = "codex’s answer";
    const decoder = createUtf8Decoder();
    let decoded = "";
    for (const byte of Buffer.from(text, "utf8")) decoded += decoder.write(Buffer.from([byte]));
    expect(decoded + decoder.end()).toBe(text);
  });
});
