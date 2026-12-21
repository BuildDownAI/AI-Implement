import { describe, it, expect, vi } from "vitest";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { testDir } from "./helpers/test-dir.js";

// Only the spawn boundary is faked, and only for the error-then-close test;
// every other test still starts a real `git` through the delegate below.
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return { ...real, spawn: vi.fn(real.spawn) };
});

import { spawn } from "node:child_process";
import { runGit } from "../pipeline/git-run.js";

/** A directory holding an executable `git` shell script. */
function fakeGit(script: string): { bin: string; dir: string } {
  const dir = testDir("git-run");
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "git"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return { bin, dir };
}

function envWithPath(bin: string): NodeJS.ProcessEnv {
  return { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` };
}

describe("runGit", () => {
  it("does not block the event loop while git runs, and returns its output written after release", async () => {
    const flags = testDir("git-run-flags");
    const marker = join(flags, "started");
    const release = join(flags, "release");
    // The child ends only after the test releases it, so a runGit that blocks the
    // event loop can never let the timer below run and this await never resolves.
    const { bin } = fakeGit(
      `printf 'before-release'\ntouch "${marker}"\nwhile [ ! -f "${release}" ]; do sleep 0.02; done\nprintf 'after-release'`,
    );
    let released = false;
    const poll = setInterval(() => {
      if (!existsSync(marker)) return;
      clearInterval(poll);
      setTimeout(() => {
        writeFileSync(release, "");
        released = true;
      }, 0);
    }, 10);
    try {
      const result = await runGit(["version"], { env: envWithPath(bin) });
      expect(released).toBe(true);
      expect(result.status).toBe(0);
      expect(Buffer.isBuffer(result.stdout)).toBe(true);
      expect(Buffer.isBuffer(result.stderr)).toBe(true);
      expect(result.stdout.toString()).toBe("before-releaseafter-release");
    } finally {
      clearInterval(poll);
    }
  });

  it("waits for close after an error and keeps the output written before it", async () => {
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    vi.mocked(spawn).mockImplementationOnce(() => child as unknown as ChildProcess);

    let settled = false;
    const pending = runGit(["version"]).then((result) => {
      settled = true;
      return result;
    });

    // The child reports a failure while still holding its stdio streams open.
    child.stdout.emit("data", Buffer.from("partial-out"));
    child.stderr.emit("data", Buffer.from("partial-err"));
    child.emit("error", new Error("late spawn failure"));
    await Promise.resolve();
    expect(settled).toBe(false);

    child.emit("close", -2, null);
    const result = await pending;

    expect(result.status).toBeNull();
    expect(result.stdout.toString()).toBe("partial-out");
    expect(result.stderr.toString()).toContain("partial-err");
    expect(result.stderr.toString()).toContain("late spawn failure");
  });

  it("resolves status null with the error text in stderr when git cannot start", async () => {
    const emptyBin = join(testDir("git-run-empty"), "bin");
    mkdirSync(emptyBin, { recursive: true });

    const result = await runGit(["version"], { env: { ...process.env, PATH: emptyBin } });

    expect(result.status).toBeNull();
    expect(Buffer.isBuffer(result.stdout)).toBe(true);
    expect(result.stdout.length).toBe(0);
    expect(Buffer.isBuffer(result.stderr)).toBe(true);
    expect(result.stderr.toString()).toContain("ENOENT");
  });

  it("collects output with no size limit", async () => {
    const size = 2 * 1024 * 1024;
    const { bin, dir } = fakeGit("cat \"$1\"");
    const payload = join(dir, "payload.bin");
    writeFileSync(payload, Buffer.alloc(size, "x"));

    const result = await runGit([payload], { env: envWithPath(bin) });

    expect(result.status).toBe(0);
    expect(result.stdout.length).toBe(size);
    expect(result.stdout.toString().at(0)).toBe("x");
    expect(result.stdout.toString().at(-1)).toBe("x");
  });

  it("returns the exit status and both streams", async () => {
    const { bin } = fakeGit("printf 'out'; printf 'err' >&2; exit 7");

    const result = await runGit(["anything"], { env: envWithPath(bin) });

    expect(result.status).toBe(7);
    expect(result.stdout.toString()).toBe("out");
    expect(result.stderr.toString()).toBe("err");
  });
});
