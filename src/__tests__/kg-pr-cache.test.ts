import { it, expect, onTestFinished, vi } from "vitest";
import { createServer, request } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { EventEmitter, once } from "node:events";
import { Readable, Writable } from "node:stream";
import type { FileHandle } from "node:fs/promises";
import { readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testDir } from "./helpers/test-dir.js";
import { testDb } from "./helpers/test-db.js";

/** The real `open`, captured by the mock below, plus an optional per-test replacement. A test sets
 *  `override` to hand the handler a controlled handle (failing `stat`, failing read stream) and to
 *  observe its `close`; unset, every caller gets the real `open`. */
const fsOpen = vi.hoisted(() => ({
  actual: undefined as undefined | typeof import("node:fs/promises").open,
  override: undefined as undefined | ((path: string, flags: string | undefined) => Promise<FileHandle>),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  fsOpen.actual = actual.open;
  return {
    ...actual,
    open: (path: string, flags?: string | number) =>
      fsOpen.override ? fsOpen.override(path, typeof flags === "string" ? flags : undefined) : actual.open(path, flags),
  };
});

async function fixture() {
  const { modules } = await testDb({ modules: {
    tokens: () => import("../runner-tokens.js"), cache: () => import("../kg-pr-cache.js"),
  } });
  const dataRoot = testDir("kg-pr-cache");
  const mint = (phase: "kg-refresh" | "implementation") =>
    modules.tokens.mintRunToken({ issueId: "kg-refresh", mappingTeamKey: "KG", phase, audience: "progress", secret: "test-secret", ttlSeconds: 3600 }).token;
  const token = mint("kg-refresh");
  const otherPhaseToken = mint("implementation");
  // Every handler promise, in request order, plus an event so a test can wait for one to be
  // registered instead of racing the server's `request` event.
  const handlers: Promise<void>[] = [];
  const handlerStarted = new EventEmitter();
  const server = createServer((req, res) => {
    const handler = req.method === "PUT" ? modules.cache.handleKgPrCachePut : modules.cache.handleKgPrCacheGet;
    handlers.push(handler(req, res, { secret: "test-secret", dataRoot }));
    handlerStarted.emit("handler");
  });
  /** The promise of the handler at `index`, waiting for it to be registered if it is not yet. */
  const handlerAt = async (index: number): Promise<Promise<void>> => {
    while (handlers.length <= index) await once(handlerStarted, "handler");
    return handlers[index];
  };
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing server");
  const put = (chunks: Buffer[], credential: string | null = token) => new Promise<number>((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port: address.port, path: "/api/runner/kg-pr-cache", method: "PUT",
      headers: credential === null ? {} : { Authorization: `Bearer ${credential}` } }, res => {
      res.resume(); res.on("end", () => resolve(res.statusCode!));
    });
    req.on("error", reject);
    void (async () => { for (const chunk of chunks) { if (!req.write(chunk)) await once(req, "drain"); } req.end(); })().catch(reject);
  });
  const get = (credential: string | null = token) => new Promise<{ status: number; body: Buffer; type?: string }>((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port: address.port, path: "/api/runner/kg-pr-cache", method: "GET",
      headers: credential === null ? {} : { Authorization: `Bearer ${credential}` } }, res => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode!, body: Buffer.concat(chunks), type: res.headers["content-type"] }));
    });
    req.on("error", reject);
    req.end();
  });
  return { put, get, token, otherPhaseToken, dir: dataRoot, port: address.port, modules, handlerAt };
}

it("stores the bytes and returns them as application/gzip", async () => {
  const { put, get, dir } = await fixture();
  const bytes = Buffer.from([0, 255, 13, 10, 31, 139]);
  expect(await put([bytes])).toBe(200);
  expect(readFileSync(join(dir, "pr-cache.json.gz"))).toEqual(bytes);
  const response = await get();
  expect(response.status).toBe(200);
  expect(response.type).toBe("application/gzip");
  expect(response.body).toEqual(bytes);
});

it("returns 404 when no cache has been stored", async () => {
  const { get } = await fixture();
  const response = await get();
  expect(response.status).toBe(404);
  expect(response.body).toHaveLength(0);
});

it("returns 500 when the cache cannot be opened", async () => {
  const { get, dir } = await fixture();
  // A self-referential symlink makes `open` fail with ELOOP, which is not the missing-file case.
  symlinkSync("pr-cache.json.gz", join(dir, "pr-cache.json.gz"));
  const response = await get();
  expect(response.status).toBe(500);
  expect(response.body).toHaveLength(0);
});

it.each(["missing", "invalid", "wrong-phase"])("rejects %s credentials on both routes", async (kind) => {
  const { put, get, otherPhaseToken, dir } = await fixture();
  const credential = kind === "missing" ? null : kind === "invalid" ? "invalid" : otherPhaseToken;
  expect(await put([Buffer.from("x")], credential)).toBe(403);
  expect((await get(credential)).status).toBe(403);
  expect(readdirSync(dir)).toEqual([]);
});

it("rejects a body above 64 MB and keeps the earlier file", async () => {
  const { put, get, dir } = await fixture();
  expect(await put([Buffer.from("good")])).toBe(200);
  const mib = Buffer.alloc(1024 * 1024, 97);
  expect(await put([...Array(64).fill(mib), Buffer.from("x")])).toBe(413);
  expect(readFileSync(join(dir, "pr-cache.json.gz"), "utf8")).toBe("good");
  expect(readdirSync(dir).filter(name => name.startsWith(".pr-cache-"))).toEqual([]);
  expect((await get()).body.toString()).toBe("good");
});

it("keeps the earlier file when an upload is aborted partway", async () => {
  const { put, get, token, dir, port, handlerAt } = await fixture();
  expect(await put([Buffer.from("good")])).toBe(200);
  // The aborted upload is the second request, so its handler is at index 1. Capture that before
  // sending it, then await it after the client closes, so the temp-file cleanup has run.
  const abortedHandler = handlerAt(1);
  await new Promise<void>((resolve) => {
    const req = request({ hostname: "127.0.0.1", port, path: "/api/runner/kg-pr-cache", method: "PUT",
      headers: { Authorization: `Bearer ${token}` } }, res => { res.resume(); });
    req.on("error", () => resolve());
    req.on("close", () => resolve());
    // Send part of a body, then abort before the request ends.
    req.write(Buffer.alloc(1024 * 1024, 97), () => req.destroy());
  });
  await (await abortedHandler);
  expect(readFileSync(join(dir, "pr-cache.json.gz"), "utf8")).toBe("good");
  expect(readdirSync(dir).filter(name => name.startsWith(".pr-cache-"))).toEqual([]);
  expect((await get()).body.toString()).toBe("good");
});

it("streams the opened file's bytes when the path is replaced before the stream starts", async () => {
  const { put, dir, modules } = await fixture();
  const original = Buffer.from("original bytes");
  expect(await put([original])).toBe(200);
  const target = join(dir, "pr-cache.json.gz");
  const { handle, size } = await modules.cache.openPrCache(target);
  onTestFinished(() => handle.close().catch(() => {}));
  // Replace the cache the way an upload does: write a temp file beside it, then rename over it.
  const replacement = join(dir, ".pr-cache-replacement");
  writeFileSync(replacement, Buffer.from("a much longer replacement body"));
  renameSync(replacement, target);
  const chunks: Buffer[] = [];
  for await (const chunk of handle.createReadStream()) chunks.push(Buffer.from(chunk as Buffer));
  const body = Buffer.concat(chunks);
  expect(body).toEqual(original);
  expect(body).toHaveLength(size);
});

/** A ServerResponse stand-in: a real Writable (so `pipeline` drives it) carrying the header methods
 *  the handler uses. `abortOnFirstWrite` models a client closing mid-download and `failWriteHead` a
 *  throw before streaming starts. */
class FakeResponse extends Writable {
  status: number | undefined;
  headers: Record<string, string | number> | undefined;
  headersSent = false;
  readonly chunks: Buffer[] = [];
  abortOnFirstWrite = false;
  failWriteHead: Error | undefined;

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (this.abortOnFirstWrite) {
      this.abortOnFirstWrite = false;
      this.destroy();
      return;
    }
    this.chunks.push(Buffer.from(chunk));
    callback();
  }

  writeHead(status: number, headers?: Record<string, string | number>): this {
    if (this.failWriteHead) throw this.failWriteHead;
    this.status = status;
    this.headers = headers;
    this.headersSent = true;
    return this;
  }
}

interface HandleOverrides {
  stat?: () => Promise<{ size: number }>;
  createReadStream?: () => Readable;
}

/** Replaces `open` for one test with a handle over the real file that records its `close`, applying
 *  any method overrides. Cleared when the test finishes. */
function openWith(closed: { value: boolean }, overrides: HandleOverrides = {}): void {
  fsOpen.override = async (path) => {
    const real = await fsOpen.actual!(path, "r");
    return {
      stat: overrides.stat ?? (() => real.stat()),
      createReadStream: overrides.createReadStream ?? (() => real.createReadStream()),
      close: async () => {
        closed.value = true;
        await real.close();
      },
    } as unknown as FileHandle;
  };
  onTestFinished(() => { fsOpen.override = undefined; });
}

const requestWith = (token: string): IncomingMessage =>
  ({ headers: { authorization: `Bearer ${token}` } } as unknown as IncomingMessage);

/** Calls the GET handler directly, so the test controls the response and the opened handle. */
async function getDirect(
  modules: Awaited<ReturnType<typeof fixture>>["modules"],
  token: string,
  dataRoot: string,
  res: FakeResponse,
): Promise<void> {
  await modules.cache.handleKgPrCacheGet(requestWith(token), res as unknown as ServerResponse, { secret: "test-secret", dataRoot });
}

it("closes the cache handle after a successful GET", async () => {
  const { dir, modules, token } = await fixture();
  const bytes = Buffer.from("cache body");
  writeFileSync(join(dir, "pr-cache.json.gz"), bytes);
  const closed = { value: false };
  openWith(closed);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => error.mockRestore());
  const res = new FakeResponse();
  await getDirect(modules, token, dir, res);
  expect(res.status).toBe(200);
  expect(res.headers).toMatchObject({ "Content-Type": "application/gzip", "Content-Length": bytes.length });
  expect(Buffer.concat(res.chunks)).toEqual(bytes);
  expect(closed.value).toBe(true);
  expect(error).not.toHaveBeenCalled();
});

it("logs an aborted GET download without rejecting, and closes the handle", async () => {
  const { dir, modules, token } = await fixture();
  writeFileSync(join(dir, "pr-cache.json.gz"), Buffer.from("cache body"));
  const closed = { value: false };
  openWith(closed);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => error.mockRestore());
  const res = new FakeResponse();
  res.abortOnFirstWrite = true;
  // Awaiting proves the aborted pipeline did not reject the handler.
  await getDirect(modules, token, dir, res);
  expect(closed.value).toBe(true);
  expect(error).toHaveBeenCalledWith("[kg-pr-cache] Read failed", expect.anything());
});

it("logs a failed GET stream without rejecting, and closes the handle", async () => {
  const { dir, modules, token } = await fixture();
  writeFileSync(join(dir, "pr-cache.json.gz"), Buffer.from("cache body"));
  const closed = { value: false };
  const readError = new Error("read failed");
  openWith(closed, { createReadStream: () => new Readable({ read() { this.destroy(readError); } }) });
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => error.mockRestore());
  const res = new FakeResponse();
  await getDirect(modules, token, dir, res);
  expect(res.status).toBe(200);
  expect(closed.value).toBe(true);
  expect(error).toHaveBeenCalledWith("[kg-pr-cache] Read failed", readError);
});

it("closes the handle when stat fails before streaming starts", async () => {
  const { dir, modules, token } = await fixture();
  writeFileSync(join(dir, "pr-cache.json.gz"), Buffer.from("cache body"));
  const closed = { value: false };
  const statError = new Error("stat failed");
  openWith(closed, { stat: async () => { throw statError; } });
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => error.mockRestore());
  const res = new FakeResponse();
  await getDirect(modules, token, dir, res);
  expect(res.status).toBe(500);
  expect(closed.value).toBe(true);
  expect(error).toHaveBeenCalledWith("[kg-pr-cache] Read failed", statError);
});

it("closes the handle when writeHead fails before streaming starts", async () => {
  const { dir, modules, token } = await fixture();
  writeFileSync(join(dir, "pr-cache.json.gz"), Buffer.from("cache body"));
  const closed = { value: false };
  openWith(closed);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => error.mockRestore());
  const res = new FakeResponse();
  const writeHeadError = new Error("writeHead failed");
  res.failWriteHead = writeHeadError;
  await getDirect(modules, token, dir, res);
  expect(res.headersSent).toBe(false);
  expect(closed.value).toBe(true);
  expect(error).toHaveBeenCalledWith("[kg-pr-cache] Read failed", writeHeadError);
});
