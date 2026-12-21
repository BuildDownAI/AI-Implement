/**
 * AII-2536: one-time admin sign-in links.
 *
 * An allowlisted `admin` on `/mcp` can mint a link that opens an ordinary admin browser session
 * for its own identity, so an agent session can reach the deployed admin pages with no person
 * present. The feature is off unless `ADMIN_SIGN_IN_LINK_ENABLED` is exactly `true` at boot —
 * there is deliberately no settings row, admin UI control or tool that changes it, so only a
 * person with deploy rights can turn it on.
 *
 * Trust boundary: the 60-second code is shown once and only its SHA-256 hash is stored. The row
 * is deleted in the same statement that reads it, so a code works one time only, and an expired
 * or later-denied link is spent rather than left replayable. No code or link reaches a log line.
 */

import { createHash, randomBytes } from "node:crypto";
import type http from "node:http";
import { z } from "zod";
import { isAllowlistReadAvailable, recheckIdentity, type RecheckResult } from "./access-entries.js";
import { createSession, SESSION_TTL_MS, type SessionIdentity } from "./admin-session.js";
import { serializeSessionCookie } from "./cookies.js";
import { getDb } from "./dedup.js";

export const SIGN_IN_LINK_TTL_MS = 60_000;

/**
 * The switch and the base URL are snapshotted when this module loads, not read per call. A change
 * to `process.env` after boot therefore changes neither the tool nor the route.
 */
export interface SignInLinkConfig {
  enabled: boolean;
  baseUrl: string | null;
}

export const SIGN_IN_LINK_CONFIG: SignInLinkConfig = {
  enabled: process.env.ADMIN_SIGN_IN_LINK_ENABLED === "true",
  baseUrl: (process.env.OAUTH_REDIRECT_BASE_URL ?? "").trim() || null,
};

/** The answer a successful creation returns, from the shared schema a code caller checks. */
export const SignInLinkAnswerSchema = z.object({
  link: z.string(),
  expiresAt: z.number().int(),
});

export type SignInLinkAnswer = z.infer<typeof SignInLinkAnswerSchema>;

export type CreateSignInLinkError =
  | "sign-in-link-disabled"
  | "sign-in-link-not-configured"
  | "sign-in-link-identity-required";

export type CreateSignInLinkResult =
  | { ok: true; answer: SignInLinkAnswer }
  | { ok: false; error: CreateSignInLinkError };

export interface SignInLinkIdentity {
  email: string;
  sub: string;
  provider: string;
  name: string | null;
}

type Db = () => ReturnType<typeof getDb>;

const hashCode = (code: string): string => createHash("sha256").update(code).digest("hex");

/**
 * Mint a one-time code, store only its hash, and answer the link. Refuses before generating
 * anything when the switch is off, the base URL is missing, or the identity is incomplete.
 */
export function createSignInLink(
  identity: Pick<SessionIdentity, "email" | "sub" | "provider" | "name">,
  now: number,
  config: SignInLinkConfig = SIGN_IN_LINK_CONFIG,
  db: Db = getDb,
): CreateSignInLinkResult {
  if (!config.enabled) return { ok: false, error: "sign-in-link-disabled" };
  if (!config.baseUrl) return { ok: false, error: "sign-in-link-not-configured" };
  if (!identity.email || !identity.sub || !identity.provider) {
    return { ok: false, error: "sign-in-link-identity-required" };
  }

  const code = randomBytes(32).toString("base64url");
  const expiresAt = now + SIGN_IN_LINK_TTL_MS;
  const conn = db();
  conn.transaction(() => {
    // Expired rows carry no value; sweep on creation as boot does.
    conn.prepare("DELETE FROM admin_sign_in_links WHERE expires_at < ?").run(now);
    conn
      .prepare(
        "INSERT INTO admin_sign_in_links (code_hash, email, sub, provider, name, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(hashCode(code), identity.email, identity.sub, identity.provider, identity.name ?? null, now, expiresAt);
  })();

  return {
    ok: true,
    answer: { link: `${config.baseUrl.replace(/\/+$/, "")}/api/auth/link/${code}`, expiresAt },
  };
}

/**
 * Consume a code: one statement deletes the row and returns its identity, so two concurrent
 * redemptions cannot both win. Expiry is checked after the delete — a presented code is spent
 * whether or not it was still valid.
 */
export function consumeSignInLink(code: string, now: number, db: Db = getDb): SignInLinkIdentity | null {
  if (!code) return null;
  const row = db()
    .prepare(
      "DELETE FROM admin_sign_in_links WHERE code_hash = ? RETURNING email, sub, provider, name, expires_at",
    )
    .get(hashCode(code)) as
    | { email: string; sub: string; provider: string; name: string | null; expires_at: number }
    | undefined;
  if (!row) return null;
  if (now >= row.expires_at) return null;
  return { email: row.email, sub: row.sub, provider: row.provider, name: row.name };
}

export interface RedeemDeps {
  config?: SignInLinkConfig;
  now?: () => number;
  db?: Db;
  recheck?: (identity: { email: string; sub: string; provider: string }) => RecheckResult;
  /** Whether the read that served `recheck` succeeded; defaults to the live flag. Read after `recheck`. */
  allowlistAvailable?: () => boolean;
  createSession?: typeof createSession;
  log?: (line: string) => void;
}

/** The one body every unknown, spent or refused link gets. */
const NOT_FOUND_BODY = JSON.stringify({ error: "Not found" });

/**
 * `GET /api/auth/link/<code>`: redeem a one-time link into a normal 24-hour admin session.
 * Every failure answers the same 404, so a caller cannot learn whether a code existed, was
 * spent, expired, or named an identity that is no longer an admin.
 */
export function handleSignInLinkRedeem(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  code: string,
  secure: boolean,
  deps: RedeemDeps = {},
): void {
  const securityHeaders = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
  const notFound = (): void => {
    res.writeHead(404, { ...securityHeaders, "Content-Type": "application/json" });
    res.end(NOT_FOUND_BODY);
  };

  const config = deps.config ?? SIGN_IN_LINK_CONFIG;
  if (!config.enabled) {
    notFound();
    return;
  }

  const stored = consumeSignInLink(code, (deps.now ?? Date.now)(), deps.db);
  if (!stored) {
    notFound();
    return;
  }

  // Authorization is re-derived now, never taken from a role stored with the code. The code is
  // already spent, so a denied identity cannot retry it after being re-admitted.
  const recheck = (deps.recheck ?? recheckIdentity)({
    email: stored.email,
    sub: stored.sub,
    provider: stored.provider,
  });
  // `recheckIdentity` can answer `ok` from the last good list after a refresh fails; a link must
  // never mint a session while the allowlist cannot be read. The flag is read after `recheck`, so
  // an expired cache has already been refreshed (and may have just failed).
  const allowlistAvailable = (deps.allowlistAvailable ?? isAllowlistReadAvailable)();
  if (!allowlistAvailable || recheck.status !== "ok" || recheck.entry.role !== "admin") {
    notFound();
    return;
  }

  const token = (deps.createSession ?? createSession)(
    { email: stored.email, sub: stored.sub, provider: stored.provider, name: stored.name },
    { signInLink: true },
  );
  (deps.log ?? console.log)(
    `[admin-session] sign-in link redeemed email=${stored.email} provider=${stored.provider} sub=${stored.sub}`,
  );
  res.writeHead(302, {
    ...securityHeaders,
    Location: "/admin",
    "Set-Cookie": serializeSessionCookie(token, SESSION_TTL_MS, secure),
  });
  res.end();
}
