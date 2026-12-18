import { spawn } from "node:child_process";

/** The subset of `spawnSync`'s result the pipeline's git call sites read. */
export interface GitResult {
  status: number | null;
  stdout: Buffer;
  stderr: Buffer;
}

export interface GitRunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Runs git without blocking the event loop, so a served runner keeps answering
 * Restate while a slow clone or push runs. Resolves with the same
 * `{ status, stdout, stderr }` shape `spawnSync` gives, with both outputs as
 * `Buffer`. It never rejects: a git that cannot start resolves with
 * `status: null` and the error text in `stderr`. Settlement happens on `close`
 * so no output is lost, and there is no output limit — the snapshot push reads
 * graph parts of up to 95 MB.
 */
export function runGit(args: string[], options: GitRunOptions = {}): Promise<GitResult> {
  return new Promise((resolve) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    const finish = (result: GitResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("git", args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      finish({ status: null, stdout: Buffer.alloc(0), stderr: Buffer.from(err instanceof Error ? err.message : String(err)) });
      return;
    }
    let spawnError: Error | undefined;
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    // `error` does not guarantee the stdio streams have closed, so record it and
    // settle on `close`, keeping whatever output the child wrote before it.
    child.on("error", (err) => {
      spawnError = err;
    });
    child.on("close", (status) =>
      finish({
        status: spawnError ? null : status,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(spawnError ? [...stderr, Buffer.from(spawnError.message)] : stderr),
      }));
  });
}
