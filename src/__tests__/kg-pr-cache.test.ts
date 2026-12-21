import { it, expect, onTestFinished } from "vitest";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { testDir } from "./helpers/test-dir.js";
import { testDb } from "./helpers/test-db.js";

async function fixture() {
  const { modules } = await testDb({ modules: {
    tokens: () => import("../runner-tokens.js"), cache: () => import("../kg-pr-cache.js"),
  } });
  const dataRoot = testDir("kg-pr-cache");
  const mint = (phase: "kg-refresh" | "implementation") =>
    modules.tokens.mintRunToken({ issueId: "kg-refresh", mappingTeamKey: "KG", phase, audience: "progress", secret: "test-secret", ttlSeconds: 3600 }).token;
  const token = mint("kg-refresh");
  const otherPhaseToken = mint("implementation");
  const server = createServer((req, res) => {
    const handler = req.method === "PUT" ? modules.cache.handleKgPrCachePut : modules.cache.handleKgPrCacheGet;
    void handler(req, res, { secret: "test-secret", dataRoot });
  });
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
  return { put, get, token, otherPhaseToken, dir: dataRoot, port: address.port };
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
  const { put, get, token, dir, port } = await fixture();
  expect(await put([Buffer.from("good")])).toBe(200);
  await new Promise<void>((resolve) => {
    const req = request({ hostname: "127.0.0.1", port, path: "/api/runner/kg-pr-cache", method: "PUT",
      headers: { Authorization: `Bearer ${token}` } }, res => { res.resume(); });
    req.on("error", () => resolve());
    req.on("close", () => resolve());
    // Send part of a body, then abort before the request ends.
    req.write(Buffer.alloc(1024 * 1024, 97), () => req.destroy());
  });
  expect(existsSync(join(dir, "pr-cache.json.gz"))).toBe(true);
  expect((await get()).body.toString()).toBe("good");
});
