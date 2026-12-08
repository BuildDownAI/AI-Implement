import crypto from "node:crypto";
import { GitHubApiError } from "./github-errors.js";
import { defaultFetchSignal } from "./github.js";
import { isValidBuilddownIssuer } from "./builddown-oidc.js";

export interface InstallationDetails {
  token: string;
  expiresAt: number; // Epoch milliseconds; 0 when GitHub omits a valid expiry.
  installationId: number;
  repositorySelection: "all" | "selected";
}

// Cache the installation identity with the token so admission and dispatch use the same install.
const tokenCache = new Map<string, { token: string; expiresAt: number; installationId: number }>();
// Cache: scopedCacheKey(owner, options) → { token, real expiresAt (ISO), staleAt (cache cutoff, ms) }
const scopedTokenCache = new Map<string, { token: string; expiresAt: string; staleAt: number; installationId: number; permissions?: Record<string, string> }>();
let cachedAppSlug: string | null = null;
const TOKEN_CACHE_TTL_MS = 50 * 60 * 1000;

/** Account identity is shared across broad and scoped tokens, including cached owner misses. */
let builddownAccount: string | null = null;
let builddownAccountCheckedAt = 0;
const BUILDDOWN_ACCOUNT_CACHE_TTL_MS = 5 * 60 * 1000;
let builddownAppSlug: string | null = null;

interface BuilddownInstallation {
  token: string;
  expiresAt: string;
  installationId: number;
  account: { login: string };
  appSlug: string;
  permissions: Record<string, string>;
  installationPermissions: Record<string, string>;
  repositorySelection: "all" | "selected";
}

/**
 * Whether this orchestrator reaches GitHub through the BuildDown control plane rather than an App of
 * its own (`GITHUB_TOKEN_SOURCE=builddown`). Own-App mode is every other value, including unset.
 */
export function isBuilddownGithubTokenSource(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return env.GITHUB_TOKEN_SOURCE === "builddown";
}

/** The BuildDown control-plane OIDC variables. All three are required together in builddown mode. */
const BUILDDOWN_OIDC_VARS = ["BUILDDOWN_OIDC_ISSUER", "BUILDDOWN_OIDC_CLIENT_ID", "BUILDDOWN_OIDC_CLIENT_SECRET"] as const;

/**
 * Boot's credential requirements for the selected GitHub token source (AII-2184). In builddown mode the
 * orchestrator holds no App of its own, so it needs the three BuildDown OIDC variables instead of the App
 * id and key. In own-App mode both App values remain required. Answers the requirements as `[key, label]`
 * pairs, never reading or returning a secret value; empty and whitespace-only values count as missing.
 */
export function githubTokenSourceBootRequirements(env: Readonly<Record<string, string | undefined>>): string[] {
  if (env.GITHUB_TOKEN_SOURCE === "builddown") {
    return BUILDDOWN_OIDC_VARS.filter((name) => !env[name]?.trim());
  }
  return ["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY"].filter((name) => !env[name]?.trim());
}

/**
 * The operator refresh-token key (AII-2184): `OPERATOR_REFRESH_TOKEN_KEY` when set, else the App private key.
 * The fallback keeps an existing orchestrator's operator sessions valid across this change. Never logs the value.
 */
export function operatorRefreshTokenKey(env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
  return env.OPERATOR_REFRESH_TOKEN_KEY || env.GITHUB_APP_PRIVATE_KEY || undefined;
}

function notInstalled(owner: string): GitHubApiError {
  return new GitHubApiError({ status: 404, path: `/orgs/${owner}/installation`,
    message: `GitHub App not installed for owner "${owner}" (404)` });
}

function checkBuilddownOwner(owner: string): void {
  if (builddownAccount !== null && builddownAccount.toLowerCase() !== owner.toLowerCase()) {
    // Keep repeated misses cheap, but rediscover a reconnected account without requiring an
    // old-owner request or a process restart. Retire both caches before accepting its replacement.
    if (Date.now() - builddownAccountCheckedAt >= BUILDDOWN_ACCOUNT_CACHE_TTL_MS) {
      clearTokenCache();
      return;
    }
    throw notInstalled(owner);
  }
}

/** Never attach upstream bodies or transport errors: either may contain credentials. */
async function builddownFetch(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, redirect: "error", signal: defaultFetchSignal() });
  } catch {
    throw new GitHubApiError({ status: 503, path: "/api/connections/github/token",
      message: "BuildDown GitHub token service unavailable" });
  }
}

async function getBuilddownInstallation(owner?: string, options?: ScopedTokenOptions): Promise<BuilddownInstallation> {
  if (owner !== undefined) checkBuilddownOwner(owner);
  const { BUILDDOWN_OIDC_ISSUER: rawIssuer, BUILDDOWN_OIDC_CLIENT_ID: clientId,
    BUILDDOWN_OIDC_CLIENT_SECRET: clientSecret } = process.env;
  if (!isValidBuilddownIssuer(rawIssuer) || !clientId || !clientSecret) {
    throw new Error("BuildDown GitHub auth needs a valid HTTPS BUILDDOWN_OIDC_ISSUER, BUILDDOWN_OIDC_CLIENT_ID and BUILDDOWN_OIDC_CLIENT_SECRET");
  }
  const issuer = rawIssuer!.replace(/\/+$/, "");
  const oauth = await builddownFetch(`${issuer}/api/auth/oauth2/token`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId,
      client_secret: clientSecret, scope: "connections:github", resource: `${issuer}/api/connections` }),
  });
  if (!oauth.ok) throw new GitHubApiError({ status: oauth.status,
    message: `BuildDown OAuth token mint failed (${oauth.status})` });
  const identity = await oauth.json().catch(() => null) as { access_token?: unknown } | null;
  if (typeof identity?.access_token !== "string" || !identity.access_token) throw new Error("Invalid BuildDown OAuth token response");
  const body: { repositories?: string[]; permissions?: Record<string, string> } = {};
  if (options?.repositories !== undefined) body.repositories = options.repositories;
  if (options?.permissions !== undefined) body.permissions = options.permissions;
  const path = "/api/connections/github/token";
  const response = await builddownFetch(`${issuer}${path}`, {
    method: "POST", headers: { Authorization: `Bearer ${identity.access_token}`, "Content-Type": "application/json" },
    body: Object.keys(body).length > 0 ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null) as { error?: unknown } | null;
    if (data?.error === "not_connected") {
      clearTokenCache();
      throw notInstalled(owner ?? "");
    }
    const status = data?.error === "rate_limited" ? 429 : data?.error === "unavailable" ? 503 : response.status;
    throw new GitHubApiError({ status, path, message: `BuildDown GitHub token mint failed (${status})` });
  }
  const data = await response.json().catch(() => null) as BuilddownInstallation | null;
  if (!data || typeof data.token !== "string" || !data.token || typeof data.expiresAt !== "string"
    || !Number.isFinite(Date.parse(data.expiresAt)) || !Number.isSafeInteger(data.installationId)
    || typeof data.account?.login !== "string" || !data.account.login || typeof data.appSlug !== "string"
    || !data.permissions || !data.installationPermissions
    || !["all", "selected"].includes(data.repositorySelection)) {
    throw new Error("Invalid BuildDown GitHub token response");
  }
  // A successful response may represent a reconnect to another account. Retire its predecessor's tokens.
  if (builddownAccount !== null && builddownAccount.toLowerCase() !== data.account.login.toLowerCase()) {
    tokenCache.clear();
    scopedTokenCache.clear();
  }
  builddownAccount = data.account.login;
  builddownAccountCheckedAt = Date.now();
  builddownAppSlug = data.appSlug;
  if (owner !== undefined) checkBuilddownOwner(owner);
  return data;
}

/**
 * Wraps raw bytes in an ASN.1 TLV (tag-length-value) structure.
 */
function wrapAsn1(tag: number, content: Buffer): Buffer {
  const len = content.length;
  let header: Buffer;
  if (len < 128) {
    header = Buffer.from([tag, len]);
  } else if (len < 256) {
    header = Buffer.from([tag, 0x81, len]);
  } else if (len < 65536) {
    header = Buffer.from([tag, 0x82, (len >> 8) & 0xff, len & 0xff]);
  } else {
    header = Buffer.from([tag, 0x83, (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff]);
  }
  return Buffer.concat([header, content]);
}

/**
 * Converts a PKCS#1 PEM key (BEGIN RSA PRIVATE KEY) to PKCS#8 (BEGIN PRIVATE KEY).
 * Node 22 / OpenSSL 3 on Alpine doesn't support PKCS#1 without the legacy provider,
 * so we wrap the PKCS#1 DER bytes in a PKCS#8 envelope.
 */
function pkcs1ToPkcs8(pkcs1Pem: string): string {
  const b64 = pkcs1Pem
    .replace(/-----BEGIN RSA PRIVATE KEY-----/, "")
    .replace(/-----END RSA PRIVATE KEY-----/, "")
    .replace(/\s+/g, "");
  const pkcs1Der = Buffer.from(b64, "base64");

  // PKCS#8 structure: SEQUENCE { version INTEGER 0, algorithm SEQUENCE { OID, NULL }, key OCTET STRING }
  const version = Buffer.from([0x02, 0x01, 0x00]);
  const rsaOid = Buffer.from([0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01]);
  const algoSeq = wrapAsn1(0x30, Buffer.concat([rsaOid, Buffer.from([0x05, 0x00])]));
  const keyOctet = wrapAsn1(0x04, pkcs1Der);
  const pkcs8Der = wrapAsn1(0x30, Buffer.concat([version, algoSeq, keyOctet]));

  const lines = pkcs8Der.toString("base64").match(/.{1,64}/g) || [];
  return `-----BEGIN PRIVATE KEY-----\n${lines.join("\n")}\n-----END PRIVATE KEY-----\n`;
}

/**
 * Parses a PEM private key, converting PKCS#1 to PKCS#8 if needed for OpenSSL 3 compat.
 */
function parsePrivateKey(pem: string): crypto.KeyObject {
  const normalized = pem.includes("-----BEGIN RSA PRIVATE KEY-----")
    ? pkcs1ToPkcs8(pem)
    : pem;
  return crypto.createPrivateKey(normalized);
}

/** The App key as configured: literal `\n` sequences unescaped, then parsed. Throws when it is not a private key. */
export function parseAppPrivateKey(raw: string): crypto.KeyObject {
  return parsePrivateKey(raw.replace(/\\n/g, "\n"));
}

/** Why the App's ID and key cannot sign a JWT, naming the variables, or null when both are set and the key parses. */
export function appCredentialsProblem(env: Readonly<Record<string, string | undefined>>): string | null {
  const missing = ["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY"].filter((name) => !env[name]);
  if (missing.length > 0) return `${missing.join(" and ")} not set`;
  try {
    parseAppPrivateKey(env.GITHUB_APP_PRIVATE_KEY!);
    return null;
  } catch {
    return "GITHUB_APP_PRIVATE_KEY does not parse as a private key";
  }
}

// exp is minted this many seconds below GitHub's 600s cap (and iat backdated the same)
// so a host clock running ahead of GitHub still validates. Larger drift needs a clock resync (NTP).
export const CLOCK_SKEW_TOLERANCE_S = 300;

/**
 * Creates a signed JWT for authenticating as a GitHub App.
 * Minted below GitHub's 10-min exp cap by CLOCK_SKEW_TOLERANCE_S so a host clock running ahead of GitHub still passes validation.
 * Exported for unit tests that assert the iat/exp skew bounds.
 */
export function createAppJwt(appId: string, privateKey: string): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    iat: now - CLOCK_SKEW_TOLERANCE_S, // 300s clock skew buffer (for hosts ahead of GitHub's time)
    exp: now + 600 - CLOCK_SKEW_TOLERANCE_S,
    iss: appId,
  })).toString("base64url");

  const signing = `${header}.${payload}`;
  const sign = crypto.createSign("RSA-SHA256");
  sign.update(signing);
  const keyObject = parseAppPrivateKey(privateKey);
  const sig = sign.sign(keyObject, "base64url");
  return `${signing}.${sig}`;
}

export function githubAppHeaders(authValue: string): Record<string, string> {
  return {
    Authorization: `Bearer ${authValue}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "ai-implement",
  };
}

/** An owner's App installation as GitHub returns it, narrowed to the fields the orchestrator reads. */
export interface AppInstallation {
  id: number;
  repository_selection: "all" | "selected";
  /** Each permission the installation has accepted, with its level ("read" or "write"). */
  permissions: Record<string, string>;
}

/**
 * Resolves the GitHub App installation for an owner.
 * Tries the org endpoint first and falls back to the user endpoint on 404.
 * Throws GitHubApiError on any non-ok response.
 */
async function resolveInstallationId(
  headers: Record<string, string>,
  owner: string,
): Promise<AppInstallation> {
  // `path` (…/installation) lets classifySyncError tell a 404-not-installed from a 404-repo-not-found.
  let installPath = `/orgs/${owner}/installation`;
  let installRes = await fetch(`https://api.github.com${installPath}`, { headers, signal: defaultFetchSignal() });
  if (installRes.status === 404) {
    installPath = `/users/${owner}/installation`;
    installRes = await fetch(`https://api.github.com${installPath}`, { headers, signal: defaultFetchSignal() });
  }
  if (!installRes.ok) {
    const body = await installRes.text();
    throw new GitHubApiError({
      status: installRes.status,
      path: installPath,
      bodyText: body,
      message: `GitHub App not installed for owner "${owner}" (${installRes.status}): ${body}`,
    });
  }
  return installRes.json() as Promise<AppInstallation>;
}

/** The App's installation on an owner. Own-App lookup returns null when absent; BuildDown mints and throws on absence. */
export async function getAppInstallation(appId: string, privateKey: string, owner: string): Promise<AppInstallation | null> {
  if (isBuilddownGithubTokenSource()) {
    const data = await getBuilddownInstallation(owner);
    return { id: data.installationId, repository_selection: data.repositorySelection, permissions: data.installationPermissions };
  }
  const jwt = createAppJwt(appId, privateKey.replace(/\\n/g, "\n"));
  try {
    return await resolveInstallationId(githubAppHeaders(jwt), owner);
  } catch (error) {
    if (error instanceof GitHubApiError && error.status === 404) return null;
    throw error;
  }
}

/** The user or organization the App's first listed installation is on, which need not be the App's owner, or null when it is installed nowhere. */
async function firstInstallationAccount(appId: string, privateKey: string): Promise<string | null> {
  const headers = githubAppHeaders(createAppJwt(appId, privateKey.replace(/\\n/g, "\n")));
  const path = "/app/installations?per_page=1";
  const res = await fetch(`https://api.github.com${path}`, { headers, signal: defaultFetchSignal() });
  if (!res.ok) {
    const body = await res.text();
    throw new GitHubApiError({ status: res.status, path, bodyText: body, message: `Failed to list the App's installations (${res.status}): ${body}` });
  }
  const installations = (await res.json()) as { account: { login: string } | null }[];
  return installations[0]?.account?.login ?? null;
}

const PERMISSION_RANK: Record<string, number> = { read: 1, write: 2, admin: 3 };

/** `owner|permission` pairs already warned about; cleared by clearTokenCache(). */
const warnedPermissionPairs = new Set<string>();

function warnPermissionOnce(owner: string, permission: string, requested: string, granted: string | undefined): void {
  const key = `${owner}|${permission}`;
  if (warnedPermissionPairs.has(key)) return;
  warnedPermissionPairs.add(key);
  console.warn(
    `[github-app-auth] Installation for "${owner}" ${granted ? "lowers" : "does not grant"} permission "${permission}": ` +
      `requested ${requested}, granted ${granted ?? "none"}; ${granted ? "minting at the granted level" : "minting without it"}`,
  );
}

/**
 * Intersects the requested permissions with what the installation grants. Drops ungranted keys,
 * lowers a level to the granted one when the granted level ranks lower, and passes through any
 * level the rank does not know. `granted` undefined means no restriction is known.
 */
function intersectPermissions(
  owner: string,
  installationId: number,
  requested: Record<string, string>,
  granted: Record<string, string> | undefined,
): Record<string, string> {
  if (!granted) return requested;
  const result: Record<string, string> = {};
  const dropped: string[] = [];
  for (const [name, level] of Object.entries(requested)) {
    const have = granted[name];
    if (have === undefined) {
      dropped.push(`${name}: ${level}`);
      warnPermissionOnce(owner, name, level, undefined);
      continue;
    }
    const want = PERMISSION_RANK[level];
    const got = PERMISSION_RANK[have];
    if (want !== undefined && got !== undefined && got < want) {
      result[name] = have;
      warnPermissionOnce(owner, name, level, have);
    } else {
      result[name] = level;
    }
  }
  if (Object.keys(result).length === 0 && dropped.length > 0) {
    throw new GitHubApiError({
      status: 403,
      path: `/app/installations/${installationId}/access_tokens`,
      bodyText: "",
      message: `GitHub App installation for owner "${owner}" grants none of the requested permissions: ${dropped.join(", ")}`,
    });
  }
  return result;
}

/**
 * Resolves the GitHub App installation for an owner and mints an installation token, returning both
 * the token and the install metadata (repo selection + account type) the install-state probe needs.
 * The org endpoint 404s on user accounts and vice versa, so try org first and fall back to user.
 *
 * Uncached — getInstallationToken is the cached, token-only view.
 */
export async function getInstallation(
  appId: string,
  privateKey: string,
  owner: string,
): Promise<InstallationDetails> {
  if (isBuilddownGithubTokenSource()) {
    const data = await getBuilddownInstallation(owner);
    return { token: data.token, expiresAt: Date.parse(data.expiresAt), installationId: data.installationId,
      repositorySelection: data.repositorySelection };
  }
  const normalizedKey = privateKey.replace(/\\n/g, "\n"); // handle \n literals from env vars
  const jwt = createAppJwt(appId, normalizedKey);
  const headers = githubAppHeaders(jwt);

  const install = await resolveInstallationId(headers, owner);

  const tokenPath = `/app/installations/${install.id}/access_tokens`;
  const tokenRes = await fetch(`https://api.github.com${tokenPath}`, { method: "POST", headers, signal: defaultFetchSignal() });
  if (!tokenRes.ok) {
    const body = await tokenRes.text();
    throw new GitHubApiError({
      status: tokenRes.status,
      path: tokenPath,
      bodyText: body,
      message: `Failed to get installation token for owner "${owner}" (${tokenRes.status}): ${body}`,
    });
  }
  const tokenData = (await tokenRes.json()) as { token: string; expires_at?: string };
  const parsedExpiry = tokenData.expires_at ? Date.parse(tokenData.expires_at) : NaN;
  const expiresAt = Number.isFinite(parsedExpiry) ? parsedExpiry : 0;

  return {
    token: tokenData.token,
    expiresAt,
    installationId: install.id,
    repositorySelection: install.repository_selection === "all" ? "all" : "selected",
  };
}

export interface ScopedTokenOptions {
  /** GitHub App permission subset, e.g. { contents: "read" }. Omit for the App's full grants. */
  permissions?: Record<string, string>;
  /** Repo names (not owner/repo) to scope to. Omit for all installation repos. */
  repositories?: string[];
  /**
   * Skip the cache read and always mint a fresh token (the cache is still updated).
   * For vending endpoints that advertise a full lifetime on the returned token.
   */
  forceRefresh?: boolean;
}

export interface ScopedInstallationToken {
  token: string;
  /** Actual token grants returned by the BuildDown control plane. */
  permissions?: Record<string, string>;
  /** GitHub's actual expiry for this token (ISO 8601), passed through verbatim. */
  expiresAt: string;
  /** The GitHub App installation the token was minted from. */
  installationId: number;
}

function scopedCacheKey(owner: string, options?: ScopedTokenOptions): string {
  const perms = options?.permissions
    ? Object.entries(options.permissions)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}:${v}`)
        .join(",")
    : "";
  const repos = options?.repositories ? [...options.repositories].sort().join(",") : "";
  return `${owner}|${perms}|${repos}`;
}

/**
 * Mints a scoped installation token for the given owner.
 * Passes `permissions` and/or `repositories` in the request body when supplied; sends no body
 * when neither is given (GitHub then grants the App's full installation permissions).
 *
 * Returns the token together with GitHub's real `expires_at`, so callers that advertise an
 * expiry downstream never have to synthesize one.
 *
 * Cache TTL is derived from `expires_at` minus a 5-minute safety margin, so the
 * cache stays accurate regardless of the actual token lifetime.
 * Cached per (owner, permissions, repositories) tuple — distinct option sets never collide.
 * In BuildDown mode, while the account is unknown, a request that names repositories first
 * makes a metadata-only request to learn the account, so a different owner answers 404 rather than 503.
 *
 * The cache key is built from the raw requested permissions, not the intersected set: the lookup
 * runs before the installation is resolved, so a cache hit stays free of a network call. Only the
 * mint body uses the intersection with the installation's granted permissions (an ungranted key is
 * dropped, a level above the grant is lowered, each warned once per owner and permission). A token
 * minted before the App was granted a permission is reused until it goes stale.
 */
export async function getScopedInstallationToken(
  appId: string,
  privateKey: string,
  owner: string,
  options?: ScopedTokenOptions,
): Promise<ScopedInstallationToken> {
  if (isBuilddownGithubTokenSource()) checkBuilddownOwner(owner);
  const cacheKey = scopedCacheKey(owner, options);
  const cached = scopedTokenCache.get(cacheKey);
  if (!options?.forceRefresh && cached && Date.now() < cached.staleAt) {
    return { token: cached.token, expiresAt: cached.expiresAt, installationId: cached.installationId,
      ...(cached.permissions ? { permissions: cached.permissions } : {}) };
  }

  if (isBuilddownGithubTokenSource()) {
    if (builddownAccount === null && options?.repositories !== undefined) {
      await getBuilddownInstallation(owner, { permissions: { metadata: "read" } });
    }
    const data = await getBuilddownInstallation(owner, options);
    const result = { token: data.token, expiresAt: data.expiresAt, installationId: data.installationId, permissions: data.permissions };
    scopedTokenCache.set(cacheKey, { ...result, staleAt: Date.parse(data.expiresAt) - 5 * 60 * 1000 });
    return result;
  }

  const normalizedKey = privateKey.replace(/\\n/g, "\n");
  const jwt = createAppJwt(appId, normalizedKey);
  const headers = githubAppHeaders(jwt);

  const install = await resolveInstallationId(headers, owner);

  const bodyData: Record<string, unknown> = {};
  if (options?.permissions && Object.keys(options.permissions).length > 0) {
    bodyData.permissions = intersectPermissions(owner, install.id, options.permissions, install.permissions);
  }
  if (options?.repositories && options.repositories.length > 0) bodyData.repositories = options.repositories;
  const hasBody = Object.keys(bodyData).length > 0;

  const tokenPath = `/app/installations/${install.id}/access_tokens`;
  const tokenRes = await fetch(`https://api.github.com${tokenPath}`, {
    method: "POST",
    headers: hasBody ? { ...headers, "Content-Type": "application/json" } : headers,
    body: hasBody ? JSON.stringify(bodyData) : undefined,
    signal: defaultFetchSignal(),
  });

  if (!tokenRes.ok) {
    const body = await tokenRes.text();
    throw new GitHubApiError({
      status: tokenRes.status,
      path: tokenPath,
      bodyText: body,
      message: `Failed to get scoped installation token for owner "${owner}" (${tokenRes.status}): ${body}`,
    });
  }

  const tokenData = (await tokenRes.json()) as { token: string; expires_at: string };
  const expMs = new Date(tokenData.expires_at).getTime();
  // Fallbacks cover GitHub omitting or sending an unparseable expires_at: assume the
  // standard ~60-minute lifetime, advertised conservatively at 55.
  const expiresAt = Number.isFinite(expMs)
    ? tokenData.expires_at
    : new Date(Date.now() + 55 * 60 * 1000).toISOString();
  const staleAt = Number.isFinite(expMs) ? expMs - 5 * 60 * 1000 : Date.now() + 50 * 60 * 1000;
  scopedTokenCache.set(cacheKey, { token: tokenData.token, expiresAt, staleAt, installationId: install.id });
  return { token: tokenData.token, expiresAt, installationId: install.id };
}

/**
 * Each page of the repository names a selected-repositories installation includes, lowercased, read through
 * GET /installation/repositories with the installation's token. A caller that stops iterating stops the reads.
 */
async function* installationRepositoryPages(token: string): AsyncGenerator<string[]> {
  const headers = githubAppHeaders(token);
  const perPage = 100;
  for (let page = 1; ; page++) {
    const path = `/installation/repositories?per_page=${perPage}&page=${page}`;
    const res = await fetch(`https://api.github.com${path}`, { headers, signal: defaultFetchSignal() });
    if (!res.ok) {
      const body = await res.text();
      throw new GitHubApiError({
        status: res.status,
        path,
        bodyText: body,
        message: `Failed to list installation repositories (${res.status}): ${body}`,
      });
    }

    const data = (await res.json()) as { total_count: number; repositories: Array<{ name: string }> };
    yield data.repositories.map((r) => r.name.toLowerCase());
    // Stop once this page was short (the last page) or we've already covered total_count.
    if (data.repositories.length < perPage || page * perPage >= data.total_count) return;
  }
}

/** Every repository name a selected-repositories installation includes, lowercased, read with that installation's token. */
export async function listInstallationRepositoryNames(token: string): Promise<Set<string>> {
  const names = new Set<string>();
  for await (const page of installationRepositoryPages(token)) {
    for (const name of page) names.add(name);
  }
  return names;
}

/**
 * The GitHub App's slug (the name in github.com/apps/<slug>/...). Immutable per app, so cached for the
 * process lifetime. Authenticates as the app (JWT) and reads GET /app
 * 
 * Derived from the credentials the orchestrator already needs, so no extra config and zero new secrets.
 */
export async function getAppSlug(appId: string, privateKey: string): Promise<string> {
  if (isBuilddownGithubTokenSource()) return builddownAppSlug ?? (await getBuilddownInstallation()).appSlug;
  if (cachedAppSlug) return cachedAppSlug;

  const app = await readAppIdentity(appId, privateKey);
  if (app.slug === null) {
    throw new GitHubApiError({
      status: app.status,
      path: "/app",
      bodyText: app.errorBody,
      message: `Failed to read GitHub App metadata (${app.status}): ${app.errorBody}`,
    });
  }
  cachedAppSlug = app.slug;
  return cachedAppSlug;
}

/** The page GitHub serves for installing the App on an account, or for adding repositories to an installation. */
export function appInstallUrl(slug: string): string {
  return `https://github.com/apps/${slug}/installations/new`;
}

/** What `GET /app` answered for the App's JWT, with GitHub's clock beside this host's. */
export interface AppIdentityRead {
  status: number;
  /** Null when GitHub answered anything but 200: a refusal (`appCredentialsRefused`) or no judgment at all. */
  slug: string | null;
  /** The webhook events the App subscribes to, null when `slug` is. */
  events: string[] | null;
  /** The response body when GitHub refused, else "". */
  errorBody: string;
  /** GitHub's time from the response's `Date` header, in epoch milliseconds, or null when absent. */
  githubTime: number | null;
  /** This host's time when the response arrived, in epoch milliseconds. */
  localTime: number;
}

/** Reads `GET /app` uncached. A refused JWT is an answer, not an error, so a caller can tell a bad key from a skewed clock. */
export async function readAppIdentity(appId: string, privateKey: string): Promise<AppIdentityRead> {
  const jwt = createAppJwt(appId, privateKey.replace(/\\n/g, "\n"));
  const res = await fetch("https://api.github.com/app", { headers: githubAppHeaders(jwt), signal: defaultFetchSignal() });
  const localTime = Date.now();
  const date = Date.parse(res.headers.get("date") ?? "");
  const githubTime = Number.isFinite(date) ? date : null;
  if (!res.ok) return { status: res.status, slug: null, events: null, errorBody: await res.text(), githubTime, localTime };
  const data = (await res.json()) as { slug: string; events: string[] };
  return { status: res.status, slug: data.slug, events: data.events, errorBody: "", githubTime, localTime };
}

/** Whether GitHub refused the App's credentials: 401 for a bad key or a skewed clock, 404 for an App ID it does not know. Any other status is GitHub not answering normally. */
export function appCredentialsRefused(read: Pick<AppIdentityRead, "status">): boolean {
  return read.status === 401 || read.status === 404;
}

export interface SourceTokenResult {
  token: string | null;
  /** "public" when the App is not installed on the owner: the token is then from an account the App is installed on, or null when it is installed nowhere. */
  authMode: "installation" | "public";
}

/**
 * Mints a scoped installation token for the given source-repo owner.
 * When the App is not installed on that owner (404 from both endpoints), the owner's public repositories are read with a token from an account the App is installed on:
 * GitHub serves public resources to any installation token without the permissions a private one needs, at that installation's rate limit,
 * where a read with no token shares 60 an hour with every client behind the same address.
 * Only an App installed nowhere reads with no token. Logs which path was taken. Any other error is rethrown unchanged.
 *
 * In builddown mode the orchestrator has no App JWT to list installations with, so an owner the
 * BuildDown installation does not cover is read with no token instead of falling back to
 * `GET /app/installations`. A covered owner still uses its installation token.
 */
export async function mintSourceTokenOrJwt(
  appId: string,
  privateKey: string,
  owner: string,
  options?: ScopedTokenOptions,
): Promise<SourceTokenResult> {
  try {
    const { token } = await getScopedInstallationToken(appId, privateKey, owner, options);
    return { token, authMode: "installation" };
  } catch (err) {
    if (!(err instanceof GitHubApiError && err.status === 404)) throw err;
    if (isBuilddownGithubTokenSource()) {
      console.log(`[deploy] BuildDown installation does not cover "${owner}". Reading its public repositories without a token (auth=public)`);
      return { token: null, authMode: "public" };
    }
  }
  const installedAccount = await firstInstallationAccount(appId, privateKey);
  if (installedAccount === null) {
    console.log(`[deploy] App not installed on "${owner}" and has no installation. Reading public repositories without a token (auth=public)`);
    return { token: null, authMode: "public" };
  }
  // A mint cannot name a repository outside its installation (GitHub answers 422), and a public one needs only metadata.
  const { token } = await getScopedInstallationToken(appId, privateKey, installedAccount, { permissions: { metadata: "read" } });
  console.log(`[deploy] App not installed on "${owner}". Reading its public repositories with the App's installation on "${installedAccount}" (auth=public)`);
  return { token, authMode: "public" };
}

/**
 * Returns a cached installation access token for the given owner.
 * Cache until five minutes before the reported expiry, or 50 minutes if absent.
 *
 * Thin caching layer over getInstallation — the hot dispatch path only needs the token.
 */
export async function getInstallationToken(
  appId: string,
  privateKey: string,
  owner: string,
): Promise<string> {
  if (isBuilddownGithubTokenSource()) checkBuilddownOwner(owner);
  const cached = tokenCache.get(owner);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.token;
  }
  return refreshInstallationToken(appId, privateKey, owner);
}

/** Return the numeric GitHub installation identity used by PR-scoped admission. */
export async function getInstallationId(
  appId: string,
  privateKey: string,
  owner: string,
): Promise<number> {
  if (isBuilddownGithubTokenSource()) checkBuilddownOwner(owner);
  const cached = tokenCache.get(owner);
  if (cached && Date.now() < cached.expiresAt) return cached.installationId;
  await refreshInstallationToken(appId, privateKey, owner);
  return tokenCache.get(owner)!.installationId;
}

/**
 * Mint and cache a new installation token even when an older cached token is
 * still within the dispatch cache window. Runner vending uses this path so a
 * refresh request cannot receive the same near-expiry token it booted with.
 */
export async function refreshInstallationToken(
  appId: string,
  privateKey: string,
  owner: string,
): Promise<string> {
  const { token, expiresAt, installationId } = await getInstallation(appId, privateKey, owner);
  const cacheExpiry = expiresAt > 0 ? expiresAt - 5 * 60 * 1000 : Date.now() + TOKEN_CACHE_TTL_MS;
  tokenCache.set(owner, { token, expiresAt: cacheExpiry, installationId });
  return token;
}

/** Clears both token caches (useful for testing). */
export function clearTokenCache(): void {
  builddownAccount = null;
  builddownAccountCheckedAt = 0;
  builddownAppSlug = null;
  tokenCache.clear();
  scopedTokenCache.clear();
  warnedPermissionPairs.clear();
}
