/**
 * Linear app authentication — mints and caches an app-actor token via the OAuth 2.0 client-credentials grant,
 * so the orchestrator acts to Linear as the app (actor=app) rather than as a personal user.
 * Mirrors the mint→cache→Bearer shape of github-app-auth.ts, simplified to a single workspace-wide token (one Linear app credential, no per-owner cache).
 */

import { defaultFetchSignal } from "./github.js";

const TOKEN_ENDPOINT = "https://api.linear.app/oauth/token";
const SCOPES = "read,write";

// App tokens are valid ~30 days.
// Re-mint an hour early so an in-flight request never rides a token that expires between the cache check and the API call landing.
const RENEW_MARGIN_MS = 60 * 60 * 1000;

/** Our internal cache shape: a usable token plus the wall-clock time to renew it at. */
interface CachedToken {
  token: string;
  expiresAt: number;
}

/** Linear's raw client-credentials token response (the external contract we translate from). */
interface TokenResponse {
  access_token: string;
  expires_in: number;
}

/** Linear answered a request with an HTTP error: the token mint, or a GraphQL call. */
export class LinearApiError extends Error {
  constructor(readonly status: number, readonly bodyText: string, message: string) {
    super(message);
    this.name = "LinearApiError";
  }
}

// Singleton state: one app credential per orchestrator, one cached token.
let clientId: string | null = null;
let clientSecret: string | null = null;
let builddownIssuer: string | null = null;
let cached: CachedToken | null = null;
let inflightMint: Promise<CachedToken> | null = null;

/** Seeds the app credential once at startup (from LINEAR_CLIENT_ID / LINEAR_CLIENT_SECRET). */
export function configureLinearAuth(id: string, secret: string): void {
  builddownIssuer = null;
  clientId = id;
  clientSecret = secret;
}

/** Shared transport validation for startup and configuration readiness. */
export function isValidBuilddownLinearIssuer(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const issuer = new URL(value);
    return issuer.protocol === "https:" && !issuer.username && !issuer.password && !issuer.search && !issuer.hash;
  } catch {
    return false;
  }
}

/** Selects the token source at startup; BuildDown never falls back to own-app credentials. */
export function configureLinearAuthFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  if (env.LINEAR_TOKEN_SOURCE === "builddown") {
    clientId = null;
    clientSecret = null;
    builddownIssuer = null;
    if (!env.BUILDDOWN_OIDC_ISSUER || !env.BUILDDOWN_OIDC_CLIENT_ID || !env.BUILDDOWN_OIDC_CLIENT_SECRET) {
      console.warn("LINEAR_TOKEN_SOURCE=builddown needs BUILDDOWN_OIDC_ISSUER, BUILDDOWN_OIDC_CLIENT_ID and BUILDDOWN_OIDC_CLIENT_SECRET");
      return false;
    }
    if (!isValidBuilddownLinearIssuer(env.BUILDDOWN_OIDC_ISSUER)) {
      console.warn("LINEAR_TOKEN_SOURCE=builddown needs a valid HTTPS BUILDDOWN_OIDC_ISSUER without credentials, query or fragment");
      return false;
    }
    clientId = env.BUILDDOWN_OIDC_CLIENT_ID;
    clientSecret = env.BUILDDOWN_OIDC_CLIENT_SECRET;
    builddownIssuer = env.BUILDDOWN_OIDC_ISSUER.replace(/\/+$/, "");
    console.warn("[linear-auth] Token source: builddown");
    return true;
  }
  const id = env.LINEAR_CLIENT_ID;
  const secret = env.LINEAR_CLIENT_SECRET;
  if (!id || !secret) return false;
  configureLinearAuth(id, secret);
  console.warn("[linear-auth] Token source: own Linear app");
  return true;
}

/** Whether the app credential is present — the "is Linear usable?" signal for callers. */
export function isLinearAuthConfigured(): boolean {
  return Boolean(clientId && clientSecret);
}

async function mintToken(): Promise<CachedToken> {
  if (!clientId || !clientSecret) {
    throw new Error("Linear auth not configured (set LINEAR_CLIENT_ID and LINEAR_CLIENT_SECRET)");
  }

  if (builddownIssuer) {
    // Never include upstream response text in errors: it may echo credentials or tokens.
    const oauth = await fetch(`${builddownIssuer}/api/auth/oauth2/token`, {
      redirect: "error",
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId,
        client_secret: clientSecret, resource: `${builddownIssuer}/api/connections`, scope: "connections:linear" }),
      signal: defaultFetchSignal(),
    });
    if (!oauth.ok) throw new LinearApiError(oauth.status, "", `BuildDown OAuth token mint failed (${oauth.status})`);
    const identity = await oauth.json().catch(() => { throw new Error("Invalid BuildDown OAuth token response"); }) as { access_token: string };
    if (typeof identity.access_token !== "string" || !identity.access_token) throw new Error("Invalid BuildDown OAuth token response");
    const res = await fetch(`${builddownIssuer}/api/connections/linear/token`, {
      redirect: "error",
      method: "POST", headers: { Authorization: `Bearer ${identity.access_token}` }, signal: defaultFetchSignal(),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => null) as { error?: string } | null;
      const code = res.status === 404 && data?.error === "not_connected" ? "not_connected"
        : res.status === 409 && data?.error === "reconnect_needed" ? "reconnect_needed" : null;
      throw new LinearApiError(res.status, code ?? "", code
        ? `BuildDown Linear ${code}: connect Linear on the BuildDown control plane`
        : `BuildDown Linear token mint failed (${res.status})`);
    }
    const data = await res.json().catch(() => { throw new Error("Invalid BuildDown Linear token response"); }) as { accessToken: string; expiresAt: string };
    const expiresAt = Date.parse(data.expiresAt);
    if (typeof data.accessToken !== "string" || !data.accessToken || !Number.isFinite(expiresAt)) {
      throw new Error("Invalid BuildDown Linear token response");
    }
    return { token: data.accessToken, expiresAt: expiresAt - RENEW_MARGIN_MS };
  }

  const tokenBody = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: clientId,
    client_secret: clientSecret,
    scope: SCOPES,
    actor: "app",
  });
  const res = await fetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: tokenBody,
    signal: defaultFetchSignal(),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new LinearApiError(res.status, body, `Linear token mint failed (${res.status}): ${body}`);
  }

  const data = (await res.json()) as TokenResponse;
  return { token: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 - RENEW_MARGIN_MS };
}

/** Returns a cached app token, minting a fresh one when absent or past its renew margin. */
export async function getLinearToken(): Promise<string> {
  if (cached && Date.now() < cached.expiresAt) {
    return cached.token;
  }

  // De-dup concurrent mints:
  // the first caller past a stale/absent cache starts the mint and parks its promise here.
  // any caller that races in while it's outstanding awaits the *same* promise instead of firing its own request.
  // Cleared in .finally so the next expiry mints afresh and a failed mint never leaves a rejected promise wedged here.
  if (!inflightMint) {
    inflightMint = mintToken().finally(() => {
      inflightMint = null;
    });
  }

  cached = await inflightMint;
  return cached.token;
}

/**
 * Runs a Linear API call with the current app token, re-minting once on a 401.
 * Linear app tokens carry no refresh token, so a token revoked or rotated before its
 * expiry surfaces as a 401 — drop the cached token, mint fresh, retry the call once.
 */
export async function withLinearToken(
  doFetch: (token: string) => Promise<Response>,
): Promise<Response> {
  const res = await doFetch(await getLinearToken());
  if (res.status !== 401) return res;

  clearLinearTokenCache();
  return doFetch(await getLinearToken());
}

/** Clears the cached token so the next call re-mints. Also used by tests. */
export function clearLinearTokenCache(): void {
  cached = null;
}

/** Test hook: seed a token so tests exercise API calls without a real mint round-trip. */
export function __setLinearTokenForTest(token: string): void {
  cached = { token, expiresAt: Date.now() + RENEW_MARGIN_MS };
}

/** Test hook: return the module credential to its unconfigured (null) state. */
export function __resetLinearAuthForTest(): void {
  builddownIssuer = null;
  clientId = null;
  clientSecret = null;
}