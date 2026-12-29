/**
 * The ChatGPT plan sign-in helper as a one-file npm package (AII-2620).
 *
 * OpenAI sends the browser back to 127.0.0.1 only, so the helper must run on the person's computer. A person who
 * connects a ChatGPT plan has no checkout of this repository, so the orchestrator serves the compiled helper as a
 * small npm package that `npx --yes <url>` installs and runs. `src/admin.ts` names the file in the pairing command;
 * `src/index.ts` serves it at `GET /downloads/<fileName>` with no session, because `npx` cannot send one.
 *
 * The archive holds the compiled helper files only. It holds no token and no pairing code. Paths, time, owner and
 * mode are fixed, so the same input gives the same bytes and the same file name.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

export interface ChatGptPlanHelperPackage {
  fileName: string;
  bytes: Buffer;
}

/** The two compiled helper files. `src/chatgpt-plan-login.ts` imports only `node:` modules and `chatgpt-plan-token.ts`. */
export interface ChatGptPlanHelperSources {
  login: Buffer | string;
  token: Buffer | string;
}

/** Reads the two compiled helper files, or `null` when they are not there (a run from TypeScript source). */
export type ChatGptPlanHelperSourceReader = () => ChatGptPlanHelperSources | null;

const FILE_NAME_PREFIX = "chatgpt-plan-login-";
const PACKAGE_JSON = JSON.stringify(
  {
    name: "chatgpt-plan-login",
    version: "1.0.0",
    type: "module",
    bin: { "chatgpt-plan-login": "bin.js" },
  },
  null,
  2,
);
const BIN_JS = [
  "#!/usr/bin/env node",
  'import { main } from "./chatgpt-plan-login.js";',
  "",
  "process.exit(await main(process.argv.slice(2)));",
  "",
].join("\n");

/**
 * Resolves the compiled helper files next to this module. Only a missing file gives `null`; any other read error
 * is thrown, so a broken deployment is not mistaken for a source run.
 */
function readCompiledHelperFiles(): ChatGptPlanHelperSources | null {
  const here = dirname(fileURLToPath(import.meta.url));
  try {
    return {
      login: readFileSync(join(here, "chatgpt-plan-login.js")),
      token: readFileSync(join(here, "chatgpt-plan-token.js")),
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function octal(value: number, length: number): Buffer {
  return Buffer.from(`${value.toString(8).padStart(length - 1, "0")}\0`, "ascii");
}

/** One ustar regular-file header. Fixed mode, owner and time; the checksum is computed over the header. */
function tarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, "utf8");
  octal(0o644, 8).copy(header, 100); // mode
  octal(0, 8).copy(header, 108); // uid
  octal(0, 8).copy(header, 116); // gid
  octal(size, 12).copy(header, 124); // size
  octal(0, 12).copy(header, 136); // mtime
  header.fill(0x20, 148, 156); // checksum field as spaces while summing
  header.write("0", 156, 1, "ascii"); // regular file
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  header.write("root", 265, 32, "ascii");
  header.write("root", 297, 32, "ascii");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
}

function tarEntry(name: string, content: Buffer): Buffer[] {
  const padding = Buffer.alloc((512 - (content.length % 512)) % 512, 0);
  return [tarHeader(name, content.length), content, padding];
}

/** The npm package as a gzip tar archive with every path under `package/`. */
function buildArchive(sources: ChatGptPlanHelperSources): Buffer {
  const files: Array<[string, Buffer]> = [
    ["package/package.json", Buffer.from(PACKAGE_JSON, "utf8")],
    ["package/chatgpt-plan-login.js", Buffer.from(sources.login)],
    ["package/chatgpt-plan-token.js", Buffer.from(sources.token)],
    ["package/bin.js", Buffer.from(BIN_JS, "utf8")],
  ];
  const parts: Buffer[] = [];
  for (const [name, content] of files) parts.push(...tarEntry(name, content));
  parts.push(Buffer.alloc(1024, 0)); // two zero blocks end the archive
  return gzipSync(Buffer.concat(parts));
}

function buildPackage(sources: ChatGptPlanHelperSources | null): ChatGptPlanHelperPackage | null {
  if (!sources) return null;
  const bytes = buildArchive(sources);
  const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 12);
  return { fileName: `${FILE_NAME_PREFIX}${hash}.tgz`, bytes };
}

let cachedPackage: ChatGptPlanHelperPackage | null | undefined;

/**
 * The helper package, or `null` when the compiled helper files are not next to this module. With the default reader
 * the result is made once for each process. An injected reader is called on every request and never touches the cache.
 */
export function getChatGptPlanHelperPackage(reader?: ChatGptPlanHelperSourceReader): ChatGptPlanHelperPackage | null {
  if (reader) return buildPackage(reader());
  if (cachedPackage === undefined) cachedPackage = buildPackage(readCompiledHelperFiles());
  return cachedPackage;
}

/**
 * Answers `GET /downloads/<fileName>`. The path is only compared with the package's own name, never used to read a
 * file. Every other name, and every name when there is no package, answers 404.
 */
export function handleChatGptPlanHelperDownload(
  pathname: string,
  res: ServerResponse,
  helperPackage: ChatGptPlanHelperPackage | null,
): void {
  if (!helperPackage || pathname !== `/downloads/${helperPackage.fileName}`) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
    return;
  }
  res.writeHead(200, {
    "Content-Type": "application/gzip",
    "Content-Length": String(helperPackage.bytes.length),
  });
  res.end(helperPackage.bytes);
}
