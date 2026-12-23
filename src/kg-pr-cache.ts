import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdir, open, rename, rm } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { verifyRunToken } from "./runner-tokens.js";

/** The ingest writes about 20 MB today; the cap leaves room for growth. */
const FILE_LIMIT = 64 * 1024 * 1024;
const FILE_NAME = "pr-cache.json.gz";

/** True only for a valid `kg-refresh` progress token. The cache is one global file, so no dispatch id is needed. */
function authorize(req: IncomingMessage, secret: string): boolean {
  const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
  const verified = bearer && secret ? verifyRunToken(bearer, secret, "progress", { consume: false }) : undefined;
  return verified?.ok === true && verified.claims.phase === "kg-refresh";
}

/**
 * Stores the KGB pull request cache. The body is streamed to a temp file beside the target and
 * renamed into place only once it is complete, so a failed or oversized upload never replaces the
 * good copy. Both base mode and KG-repo mode use the same file.
 */
export async function handleKgPrCachePut(
  req: IncomingMessage,
  res: ServerResponse,
  input: { secret: string; dataRoot: string },
): Promise<void> {
  const reply = (status: number) => {
    if (!res.headersSent) {
      res.writeHead(status);
      res.end();
    }
  };
  if (!authorize(req, input.secret)) {
    reply(403);
    return;
  }
  const target = join(input.dataRoot, FILE_NAME);
  let temporary: string | undefined;
  try {
    await mkdir(input.dataRoot, { recursive: true });
    temporary = join(input.dataRoot, `.pr-cache-${randomUUID()}`);
    const file = await open(temporary, "wx");
    let bytes = 0;
    let overflow = false;
    try {
      // Do not destroy the request on overflow: the caller must receive the 413.
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buffer.length;
        if (bytes > FILE_LIMIT) {
          overflow = true;
          break;
        }
        await file.writeFile(buffer);
      }
    } finally {
      await file.close();
    }
    if (overflow) {
      await rm(temporary, { force: true });
      temporary = undefined;
      req.resume();
      reply(413);
      return;
    }
    await rename(temporary, target);
    temporary = undefined;
    console.log(`[kg-pr-cache] stored bytes=${bytes}`);
    reply(200);
  } catch (err) {
    console.error("[kg-pr-cache] Upload failed", err);
    reply(500);
  } finally {
    if (temporary) await rm(temporary, { force: true }).catch(() => {});
  }
}

/**
 * Opens the cache once and takes its size from that same handle. On POSIX an open file keeps its
 * content after a `rename` replaces the path, so a concurrent upload can never make the streamed
 * body disagree with the `Content-Length` read here.
 */
export async function openPrCache(target: string): Promise<{ handle: FileHandle; size: number }> {
  const handle = await open(target, "r");
  try {
    return { handle, size: (await handle.stat()).size };
  } catch (err) {
    await handle.close().catch(() => {});
    throw err;
  }
}

/** Returns the stored pull request cache, or 404 when no refresh has written one yet. */
export async function handleKgPrCacheGet(
  req: IncomingMessage,
  res: ServerResponse,
  input: { secret: string; dataRoot: string },
): Promise<void> {
  if (!authorize(req, input.secret)) {
    if (!res.headersSent) {
      res.writeHead(403);
      res.end();
    }
    return;
  }
  const target = join(input.dataRoot, FILE_NAME);
  let opened: { handle: FileHandle; size: number };
  try {
    opened = await openPrCache(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      res.writeHead(404);
      res.end();
      return;
    }
    console.error("[kg-pr-cache] Read failed", err);
    res.writeHead(500);
    res.end();
    return;
  }
  try {
    res.writeHead(200, { "Content-Type": "application/gzip", "Content-Length": opened.size });
    // pipeline destroys both streams on a read error or a client abort, and its rejection is
    // swallowed here: an aborted download is routine, not an unhandled handler failure.
    await pipeline(opened.handle.createReadStream(), res);
  } catch (err) {
    console.error("[kg-pr-cache] Read failed", err);
  } finally {
    await opened.handle.close().catch(() => {});
  }
}
