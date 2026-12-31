import type { RepoMapping } from "./config.js";
import { getScopedInstallationToken } from "./github-app-auth.js";
import { gitHubAppErrorChecks, pointAtSetupChecks } from "./setup-checks/recheck.js";
import { verifyRunToken } from "./runner-tokens.js";

export interface HandleDependencyTokenInput {
  authorization: string | undefined;
  secret: string;
  githubAppId: string;
  githubAppPrivateKey: string;
  resolveMapping: (mappingTeamKey: string) => RepoMapping | undefined;
  kgBaseMode: boolean;
}

export interface HandleDependencyTokenOutput {
  status: number;
  body: Record<string, unknown>;
}

// All authentication and authorization failures return the same body and status
// to prevent caller enumeration — the specific reason is logged server-side only.
const AUTH_FAILURE: HandleDependencyTokenOutput = {
  status: 403,
  body: { error: "Unauthorized" },
};

function parseBearerToken(authorization: string | undefined): string | null {
  if (!authorization || !authorization.startsWith("Bearer")) return null;
  let i = "Bearer".length;
  while (i < authorization.length && authorization.charCodeAt(i) <= 32) i += 1;
  if (i === "Bearer".length || i === authorization.length) return null;
  return authorization.slice(i);
}

export async function handleDependencyTokenRequest(
  input: HandleDependencyTokenInput,
): Promise<HandleDependencyTokenOutput> {
  const bearerToken = parseBearerToken(input.authorization);
  if (!bearerToken) {
    console.warn("[dependency-token] Missing or malformed Authorization header");
    return AUTH_FAILURE;
  }

  const verified = verifyRunToken(bearerToken, input.secret, "progress", { consume: false });
  if (!verified.ok) {
    console.warn(`[dependency-token] Token verification failed: ${verified.reason}`);
    return AUTH_FAILURE;
  }

  const mapping = input.resolveMapping(verified.mappingTeamKey);
  if (!mapping) {
    console.warn(`[dependency-token] No mapping for teamKey=${verified.mappingTeamKey}`);
    return AUTH_FAILURE;
  }

  // Both conditions: a customer-mode refresh has the same phase and runs the customer's KG repo code.
  const baseKgRefresh = input.kgBaseMode && verified.claims.phase === "kg-refresh";
  if (!baseKgRefresh && mapping.dependencyTokenScope !== "installation") {
    console.warn(`[dependency-token] dependencyTokenScope not enabled for teamKey=${verified.mappingTeamKey}`);
    return AUTH_FAILURE;
  }

  try {
    // forceRefresh: the credential helper refreshes purely on expires_at — never on 401 —
    // so a vend must return a full-lifetime token. A cache hit could be minutes from
    // expiry, and once it lapses every sibling clone fails for the rest of the run.
    const { token, expiresAt } = await getScopedInstallationToken(
      input.githubAppId,
      input.githubAppPrivateKey,
      mapping.owner,
      { permissions: { contents: "read", pull_requests: "read" }, forceRefresh: true },
    );
    return { status: 200, body: { token, expires_at: expiresAt } };
  } catch (err) {
    const pointer = pointAtSetupChecks({ ids: gitHubAppErrorChecks(err), project: verified.mappingTeamKey, cause: "token-vending" });
    console.error(`[dependency-token] Failed to mint installation token${pointer}:`, err);
    return { status: 500, body: { error: "Failed to mint token" } };
  }
}
