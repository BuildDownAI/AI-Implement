import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import {
  getChatGptPlanHelperPackage,
  handleChatGptPlanHelperDownload,
  type ChatGptPlanHelperPackage,
  type ChatGptPlanHelperSources,
} from "../chatgpt-plan-helper-package.js";
import { testDir } from "./helpers/test-dir.js";

/** The two helper sources compiled the way `tsc` emits them, so the archive can be run by Node. */
function compiledSources(): ChatGptPlanHelperSources {
  const compile = (file: string): string =>
    ts.transpileModule(readFileSync(join("src", file), "utf8"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText;
  return { login: compile("chatgpt-plan-login.ts"), token: compile("chatgpt-plan-token.ts") };
}

function unpack(helperPackage: ChatGptPlanHelperPackage): string {
  const dir = testDir("chatgpt-helper-unpack");
  const archive = join(dir, "helper.tgz");
  writeFileSync(archive, helperPackage.bytes);
  const result = spawnSync("tar", ["-xzf", archive, "-C", dir], { encoding: "utf8" });
  expect(result.status).toBe(0);
  return dir;
}

describe("ChatGPT plan helper package", () => {
  it("holds exactly the four files, with the manifest and shebang npx needs", async () => {
    const helperPackage = getChatGptPlanHelperPackage(() => compiledSources());
    expect(helperPackage).not.toBeNull();
    const dir = testDir("chatgpt-helper-list");
    const archive = join(dir, "helper.tgz");
    writeFileSync(archive, helperPackage!.bytes);
    const listed = spawnSync("tar", ["-tzf", archive], { encoding: "utf8" });
    expect(listed.status).toBe(0);
    expect(listed.stdout.trim().split("\n").sort()).toEqual([
      "package/bin.js",
      "package/chatgpt-plan-login.js",
      "package/chatgpt-plan-token.js",
      "package/package.json",
    ]);

    const extracted = unpack(helperPackage!);
    const manifest = JSON.parse(readFileSync(join(extracted, "package/package.json"), "utf8"));
    expect(manifest.name).toBe("chatgpt-plan-login");
    expect(manifest.version).toBe("1.0.0");
    expect(manifest.type).toBe("module");
    expect(Object.keys(manifest.bin)).toHaveLength(1);
    expect(manifest.engines).toBeUndefined();
    expect(manifest.dependencies).toBeUndefined();
    expect(readFileSync(join(extracted, "package/bin.js"), "utf8").split("\n")[0]).toBe("#!/usr/bin/env node");
  });

  it("names the file after the hash of its bytes and is deterministic", async () => {
    const first = getChatGptPlanHelperPackage(() => compiledSources());
    const second = getChatGptPlanHelperPackage(() => compiledSources());
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(first!.bytes.equals(second!.bytes)).toBe(true);
    const hash = createHash("sha256").update(first!.bytes).digest("hex").slice(0, 12);
    expect(first!.fileName).toBe(`chatgpt-plan-login-${hash}.tgz`);
    expect(second!.fileName).toBe(first!.fileName);
  });

  it("gives null when the reader finds no compiled files", () => {
    expect(getChatGptPlanHelperPackage(() => null)).toBeNull();
  });

  it("does not let an injected reader change the cached default result", () => {
    // A source run has no compiled files next to this module, so the default reader gives null.
    const fromDefault = getChatGptPlanHelperPackage();
    expect(fromDefault).toBeNull();
    expect(getChatGptPlanHelperPackage(() => compiledSources())).not.toBeNull();
    expect(getChatGptPlanHelperPackage()).toBe(fromDefault);
  });

  it("runs main from a link to the unpacked bin.js", async () => {
    const helperPackage = getChatGptPlanHelperPackage(() => compiledSources());
    expect(helperPackage).not.toBeNull();
    const extracted = unpack(helperPackage!);
    const linkDir = testDir("chatgpt-helper-link");
    const link = join(linkDir, "chatgpt-plan-login");
    symlinkSync(join(extracted, "package/bin.js"), link);
    // No arguments: main prints the usage text and returns 2. Under the old main-module condition this would be 0
    // and silent, because argv[1] is the link and not the module.
    const run = spawnSync(process.execPath, [link], { encoding: "utf8" });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("usage: chatgpt-plan-login");
  });
});

describe("ChatGPT plan helper download route", () => {
  let helperPackage: ChatGptPlanHelperPackage;
  let server: http.Server;
  let base: string;

  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function start(served: ChatGptPlanHelperPackage | null): Promise<string> {
    server = http.createServer((req, res) => {
      handleChatGptPlanHelperDownload((req.url ?? "/").split("?")[0], res, served);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it("serves the package bytes for its own file name", async () => {
    helperPackage = getChatGptPlanHelperPackage(() => compiledSources())!;
    base = await start(helperPackage);
    const res = await fetch(`${base}/downloads/${helperPackage.fileName}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/gzip");
    expect(Buffer.from(await res.arrayBuffer()).equals(helperPackage.bytes)).toBe(true);
  });

  it("answers 404 for another name under /downloads/", async () => {
    helperPackage = getChatGptPlanHelperPackage(() => compiledSources())!;
    base = await start(helperPackage);
    expect((await fetch(`${base}/downloads/other.tgz`)).status).toBe(404);
  });

  it("answers 404 for every name when the package is null", async () => {
    helperPackage = getChatGptPlanHelperPackage(() => compiledSources())!;
    base = await start(null);
    expect((await fetch(`${base}/downloads/${helperPackage.fileName}`)).status).toBe(404);
    expect((await fetch(`${base}/downloads/anything.tgz`)).status).toBe(404);
  });
});
