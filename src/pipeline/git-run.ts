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
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (err) =>
      finish({ status: null, stdout: Buffer.concat(stdout), stderr: Buffer.from(err.message) }));
    child.on("close", (status) =>
      finish({ status, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) }));
  });
}
