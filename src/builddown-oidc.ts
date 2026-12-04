/** Shared transport validation for startup and configuration readiness. */
export function isValidBuilddownIssuer(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const issuer = new URL(value);
    return issuer.protocol === "https:" && !issuer.username && !issuer.password && !issuer.search && !issuer.hash;
  } catch {
    return false;
  }
}

