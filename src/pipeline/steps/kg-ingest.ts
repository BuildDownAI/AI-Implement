import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { cpSync, rmSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, openAsBlob } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseSourceResults } from "../../kg-source-results.js";
import type { SourceResult } from "../../kg-source-results.js";
import type { PipelineContext, StepModule, StepReporter } from "../types.js";

/** Coded failure raised when the kg_ingest subprocess exits with a non-zero code. */
export class KgIngestError extends Error {
  readonly code = "KG_INGEST_FAILED";
  readonly exitCode: number;
  readonly outputTail: string;
  constructor(exitCode: number, outputTail: string) {
    super(`KG_INGEST_FAILED: exit ${exitCode}\n${outputTail}`);
    this.exitCode = exitCode;
    this.outputTail = outputTail;
  }
}

const MAX_TAIL_LINES = 40;
const MAX_TAIL_BYTES = 8192;

const SIGNAL_TOKENS = new Set(["commits:", "prs:", "pr_error:", "people:", "issues:", "tracker:", "KG_PR_CACHE:"]);

/** Returns true for lines that name a result or a cause worth echoing to the run log. */
export function isSignalLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("==")) return true;
  if (trimmed.includes("SKIPPED")) return true;
  const firstToken = trimmed.split(/\s+/)[0];
  return SIGNAL_TOKENS.has(firstToken ?? "");
}

type SpawnImplFn = (
  command: string,
  args: string[],
  options: { cwd: string; stdio: ["ignore", "pipe", "pipe"]; env?: NodeJS.ProcessEnv },
) => ChildProcess;

interface KgIngestInputs extends Record<string, unknown> {
  /** KG source repo workspace — the directory the ingest runs in. */
  workspaceDir: string;
  kgBaseMode?: boolean;
  /** Absolute path to the cloned code repo. Omit when clone-code-repo was skipped. */
  codeRepoDir?: string;
  /** Absolute path to the repos/ directory holding secondary repo clones. Passed as --repos-root. */
  reposRootDir?: string;
  /** Short-lived installation token forwarded as GH_TOKEN to the ingest subprocess so
   *  gh commands (e.g. gh pr list) can authenticate. Sourced from ctx.data.dependencyToken. */
  ghToken?: string;
  /** Bare orchestrator URL, used to fetch and store the pull request cache. */
  callbackUrl?: string;
  /** Injectable fetch for testing. */
  fetchImpl?: typeof fetch;
  /** Injectable spawn for testing. */
  spawnImpl?: SpawnImplFn;
  /** Injectable writeFileSync for testing. */
  writeFileSyncImpl?: (path: string, data: string) => void;
  /** Injectable mkdirSync for testing. */
  mkdirSyncImpl?: (path: string, opts: { recursive: boolean }) => void;
  /** Injectable existsSync for testing. */
  existsSyncImpl?: (path: string) => boolean;
  /** Injectable recursive directory removal/copy for testing. */
  rmSyncImpl?: (path: string, opts: { recursive: boolean; force: boolean }) => void;
  cpSyncImpl?: (src: string, dest: string, opts: { recursive: boolean }) => void;
  /** Injectable readdirSync for testing. */
  readdirSyncImpl?: (path: string) => string[];
  /** Injectable readFileSync for testing. */
  readFileSyncImpl?: (path: string, enc: "utf-8") => string;
}

interface KgIngestOutputs extends Record<string, unknown> {
  statsFile: string | null;
  /** Per-source results from ai-output/source-results.json; empty when absent. */
  sourceResults: SourceResult[];
}

interface KgStats {
  quads: number;
  vectors?: number;
  docPages?: number;
  durationSec?: number;
}

function tryParseStats(line: string): KgStats | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const obj = JSON.parse(trimmed) as unknown;
    if (
      obj !== null &&
      typeof obj === "object" &&
      !Array.isArray(obj) &&
      typeof (obj as Record<string, unknown>).quads === "number"
    ) {
      return obj as KgStats;
    }
  } catch {
    // not a valid JSON stats line
  }
  return null;
}

function fallbackStatsFromParts(
  workspaceDir: string,
  existsFn: (p: string) => boolean,
  readdirFn: (p: string) => string[],
  readFileFn: (p: string, enc: "utf-8") => string,
  durationSec: number,
): KgStats {
  const partsDir = join(workspaceDir, "snapshot", "parts");
  if (!existsFn(partsDir)) return { quads: 0, vectors: 0, docPages: 0, durationSec };
  let total = 0;
  let files: string[];
  try {
    files = readdirFn(partsDir).filter((f) => f.endsWith(".nt"));
  } catch {
    return { quads: 0, vectors: 0, docPages: 0, durationSec };
  }
  for (const file of files) {
    try {
      const content = readFileFn(join(partsDir, file), "utf-8");
      total += content.split("\n").filter((l) => l.trim().length > 0).length;
    } catch {
      // skip unreadable files
    }
  }
  return { quads: total, vectors: 0, docPages: 0, durationSec };
}

function buildLineReader(
  stream: NodeJS.ReadableStream,
  onLine: (line: string) => void,
): void {
  let buf = "";
  stream.on("data", (chunk: Buffer | string) => {
    buf += typeof chunk === "string" ? chunk : chunk.toString("utf-8");
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      onLine(line);
    }
  });
  stream.on("end", () => {
    if (buf) onLine(buf);
  });
}

export const kgIngestStep: StepModule<KgIngestInputs, KgIngestOutputs> = {
  async run(
    _context: PipelineContext,
    inputs: KgIngestInputs,
    _reporter: StepReporter,
  ): Promise<KgIngestOutputs> {
    const {
      workspaceDir,
      codeRepoDir,
      reposRootDir,
      ghToken,
      callbackUrl,
      fetchImpl,
      spawnImpl,
      writeFileSyncImpl: writeFn = writeFileSync,
      mkdirSyncImpl: mkdirFn = (p, o) => mkdirSync(p, o),
      existsSyncImpl: existsFn = existsSync,
      rmSyncImpl: rmFn = rmSync,
      cpSyncImpl: cpFn = cpSync,
      readdirSyncImpl: readdirFn = (p) => readdirSync(p) as string[],
      readFileSyncImpl: readFileFn = (p, enc) => readFileSync(p, enc),
    } = inputs;

    if (!codeRepoDir) {
      throw new KgIngestError(
        1,
        "no code repo in workspace — clone-code-repo step was skipped or failed",
      );
    }

    if (!ghToken) {
      console.warn("[kg-ingest] GH_TOKEN not available — gh commands may fail (no dependency token)");
    }

    const spawnFn: SpawnImplFn =
      spawnImpl ??
      ((cmd, args, opts) =>
        spawn(cmd, args, opts as Parameters<typeof spawn>[2]) as ChildProcess);

    const tailBuffer: string[] = [];

    function pushTail(line: string): void {
      tailBuffer.push(line);
      if (tailBuffer.length > MAX_TAIL_LINES) tailBuffer.shift();
    }

    function currentTail(): string {
      let tail = tailBuffer.join("\n");
      if (tail.length > MAX_TAIL_BYTES) {
        tail = "..." + tail.slice(tail.length - MAX_TAIL_BYTES);
      }
      return tail;
    }

    async function runSetup(command: string, args: string[]): Promise<void> {
      await new Promise<void>((resolve, reject) => {
        const proc = spawnFn(command, args, {
          cwd: workspaceDir,
          stdio: ["ignore", "pipe", "pipe"],
        });
        buildLineReader(proc.stdout!, pushTail);
        buildLineReader(proc.stderr!, pushTail);
        proc.on("close", (code) => {
          if (code === 0) {
            resolve();
          } else {
            reject(new KgIngestError(code ?? 1, currentTail()));
          }
        });
        proc.on("error", (err) => {
          reject(new KgIngestError(1, `spawn error (${command}): ${err.message}`));
        });
      });
    }

    let venvPython = join(workspaceDir, ".venv", "bin", "python");
    const venvPip = join(workspaceDir, ".venv", "bin", "pip");

    if (!inputs.kgBaseMode && existsFn("/opt/kg-base/kg_ingest")) {
      // The CLI resolves data paths beside its code, so execute image code from
      // the customer workspace. Replace only code/ontology; root files feed self-ingest.
      for (const dir of ["kg_ingest", "kg_query", "ontology"]) {
        const destination = join(workspaceDir, dir);
        rmFn(destination, { recursive: true, force: true });
        cpFn(join("/opt/kg-base", dir), destination, { recursive: true });
      }
      venvPython = "/opt/kg-base/.venv/bin/python";
      console.log(`[kg-ingest] KG code: /opt/kg-base @ ${readFileFn("/opt/kg-base/.base-commit", "utf-8").trim()}`);
    } else if (!inputs.kgBaseMode) {
      if (!existsFn(join(workspaceDir, "kg_ingest"))) {
        throw new KgIngestError(1, "no KG code: the runner image has no /opt/kg-base and the KG repository has no kg_ingest");
      }
      console.log("[kg-ingest] KG code: workspace");
      console.log("[kg-ingest] python3 -m venv .venv");
      await runSetup("python3", ["-m", "venv", ".venv"]);

      console.log("[kg-ingest] pip install -r requirements.txt");
      await runSetup(venvPip, ["install", "-r", "requirements.txt"]);
    }

    // Reset the shared tail buffer so ingest failures only contain ingest output,
    // not leftover venv-setup or pip-install lines.
    tailBuffer.length = 0;

    // The cache only saves GitHub requests, so a failed fetch or store is logged and the
    // refresh goes on. Without a callback URL (the local dev harness) neither runs.
    const progressToken = process.env.RUN_PROGRESS_TOKEN?.trim();
    const fetchFn = fetchImpl ?? fetch;
    const cacheUrl = callbackUrl ? `${callbackUrl.replace(/\/$/, "")}/api/runner/kg-pr-cache` : null;
    const prCacheInput = join(workspaceDir, "pr-cache.in.json.gz");
    let prCacheLoaded = false;

    if (cacheUrl && progressToken) {
      try {
        const response = await fetchFn(cacheUrl, {
          headers: { Authorization: `Bearer ${progressToken}` },
          signal: AbortSignal.timeout(120_000),
        });
        if (response.status === 200) {
          // Write the whole body before passing the flag: a truncated file must never reach the CLI.
          await writeFile(prCacheInput, Buffer.from(await response.arrayBuffer()));
          prCacheLoaded = true;
        } else {
          await response.body?.cancel();
          console.log(`[kg-ingest] pr cache: GET HTTP ${response.status}`);
        }
      } catch (err) {
        console.log(`[kg-ingest] pr cache: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const ingestArgs = ["-m", "kg_ingest", "refresh"];
    if (inputs.kgBaseMode) ingestArgs.push("--no-embed");
    if (codeRepoDir) ingestArgs.push("--code-repo", codeRepoDir);
    if (reposRootDir) ingestArgs.push("--repos-root", reposRootDir);
    if (prCacheLoaded) ingestArgs.push("--pr-cache", prCacheInput);

    const trackerDataFile = join(workspaceDir, "tracker-data.json");
    if (existsFn(trackerDataFile)) ingestArgs.push("--tracker-data", trackerDataFile);

    console.log(`[kg-ingest] ${venvPython} ${ingestArgs.join(" ")}`);
    const start = Date.now();

    const ingestEnv: NodeJS.ProcessEnv = ghToken
      ? { ...process.env, GH_TOKEN: ghToken }
      : process.env;

    const stdoutLines: string[] = [];
    const logLines: string[] = [];
    const aiOutputDir = join(workspaceDir, "ai-output");
    mkdirFn(aiOutputDir, { recursive: true });

    // The ingest writes the cache also on a failed run, and every entry is good GitHub data,
    // so the upload runs whatever the exit code. Its own failures only log.
    async function storePrCache(): Promise<void> {
      if (!cacheUrl || !progressToken) return;
      try {
        const cacheFile = join(aiOutputDir, "pr-cache.json.gz");
        if (!existsFn(cacheFile)) return;
        const response = await fetchFn(cacheUrl, {
          method: "PUT",
          headers: { Authorization: `Bearer ${progressToken}`, "Content-Type": "application/gzip" },
          body: await openAsBlob(cacheFile),
          signal: AbortSignal.timeout(120_000),
        });
        await response.body?.cancel();
        if (!response.ok) console.log(`[kg-ingest] pr cache: PUT HTTP ${response.status}`);
      } catch (err) {
        console.log(`[kg-ingest] pr cache: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    try {
      await new Promise<void>((resolve, reject) => {
        const proc = spawnFn(venvPython, ingestArgs, {
          cwd: workspaceDir,
          stdio: ["ignore", "pipe", "pipe"],
          env: ingestEnv,
        });

        buildLineReader(proc.stdout!, (line) => {
          pushTail(line);
          stdoutLines.push(line);
          logLines.push(line);
          if (isSignalLine(line)) console.log(`[kg-ingest] ${line}`);
        });
        buildLineReader(proc.stderr!, (line) => {
          pushTail(line);
          logLines.push(line);
          if (isSignalLine(line)) console.log(`[kg-ingest] ${line}`);
        });

        proc.on("close", (code) => {
          if (code === 0) {
            resolve();
          } else {
            const exitCode = code ?? 1;
            reject(new KgIngestError(exitCode, currentTail()));
          }
        });

        proc.on("error", (err) => {
          reject(new KgIngestError(1, `spawn error: ${err.message}`));
        });
      });
    } finally {
      writeFn(join(aiOutputDir, "kg-ingest.log"), logLines.join("\n"));
      await storePrCache();
    }

    const durationSec = (Date.now() - start) / 1000;

    // Use last-match-wins so a final summary line takes precedence over any
    // interim progress lines the CLI might emit with the same shape.
    let stats: KgStats | null = null;
    for (const line of stdoutLines) {
      const parsed = tryParseStats(line);
      if (parsed) stats = parsed;
    }

    if (!stats) {
      stats = fallbackStatsFromParts(workspaceDir, existsFn, readdirFn, readFileFn, durationSec);
    } else {
      // Ensure all four fields required by the review rubric are present.
      stats = {
        quads: stats.quads,
        vectors: stats.vectors ?? 0,
        docPages: stats.docPages ?? 0,
        durationSec: stats.durationSec ?? durationSec,
      };
    }

    const statsFile = join(aiOutputDir, "kg-stats.json");
    writeFn(statsFile, JSON.stringify(stats));
    console.log(`[kg-ingest] done in ${durationSec.toFixed(1)}s; wrote ${statsFile}`);

    let sourceResults: SourceResult[] = [];
    const resultsFile = join(aiOutputDir, "source-results.json");
    if (existsFn(resultsFile)) {
      try {
        sourceResults = parseSourceResults(JSON.parse(readFileFn(resultsFile, "utf-8")));
        console.log(`[kg-ingest] read ${sourceResults.length} source result(s) from ${resultsFile}`);
      } catch (err) {
        console.log(`[kg-ingest] ${resultsFile} unreadable (${err instanceof Error ? err.message : String(err)}); no per-source ingest results`);
      }
    } else {
      console.log("[kg-ingest] no source-results.json; no per-source ingest results");
    }

    return { statsFile, sourceResults };
  },
};
