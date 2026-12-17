import { getRunnerImageAllowedPrefixes } from "./orchestrator-settings.js";

declare global {
  namespace NodeJS {
    interface ProcessEnv {
      AI_IMPLEMENT_RUNNER_IMAGE?: string;
      SESSION_IMAGE?: string;
      AI_IMPLEMENT_FLY_RUNNER_IMAGE?: string;
    }
  }
}

const CACHE_TTL_MS = 60_000;
const IMAGE_KEY_RE = /^image:\s*(\S+)\s*$/m;
// Registry ref: host/name(/subpath)* followed by either ":tag" or "@digest".
// No whitespace allowed. Examples accepted:
//   ghcr.io/acme/runner:v3
//   ghcr.io/acme/runner@sha256:abc123
// Rejected: bare names, missing tag/digest, anything with spaces.
const VALID_IMAGE_RE = /^[^\s@]+(\/[^\s@:]+)+(:[^\s@]+|@[^\s]+)$/;

type CacheEntry = { expiresAt: number; image: string; source: "override" | "default" };

const cache = new Map<string, CacheEntry>();

export function __clearRepoImageCacheForTests(): void {
  cache.clear();
}

export interface ResolveSessionImageInput {
  owner: string;
  repo: string;
  token: string;
  defaultImage: string;
  /** Injected for tests. Defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Injected for tests. Defaults to `Date.now`. */
  nowMs?: () => number;
}

export interface ResolveSessionImageResult {
  image: string;
  source: "override" | "default";
}

const BUILTIN_IMAGE_PREFIX = "ghcr.io/builddownai/";

/** Thrown when the resolved runner image is outside the allowlist. */
export class RunnerImageNotAllowedError extends Error {
  constructor(
    readonly image: string,
    readonly owner: string,
    readonly allowedPrefixes: string[],
    repo?: string,
  ) {
    super(
      `runner image ${image} for ${owner}${repo ? `/${repo}` : ""} is not allowed; `
      + `allowed prefixes: ${allowedPrefixes.join(", ")}; add a prefix at /admin#settings`,
    );
    this.name = "RunnerImageNotAllowedError";
  }
}

function allowedPrefixList(owner: string, extraPrefixes: string[]): string[] {
  return [...new Set([BUILTIN_IMAGE_PREFIX, `ghcr.io/${owner.toLowerCase()}/`, ...extraPrefixes])];
}

/** Literal prefix match only: a stored prefix is never compiled into a RegExp or glob. */
export function isRunnerImageAllowed(image: string, owner: string, extraPrefixes: string[]): boolean {
  return allowedPrefixList(owner, extraPrefixes).some((prefix) => prefix !== "" && image.startsWith(prefix));
}

/** The image build stamps the runner image a Fly-launched orchestrator pairs with. */
function stampedFlyRunnerImage(): string | null {
  const stamped = process.env.AI_IMPLEMENT_FLY_RUNNER_IMAGE?.trim();
  return stamped ? stamped : null;
}

function assertRunnerImageAllowed(result: ResolveSessionImageResult, owner: string, repo: string): void {
  const extra = getRunnerImageAllowedPrefixes();
  if (isRunnerImageAllowed(result.image, owner, extra)) return;
  // The stamp is trusted only as the fallback image, by exact name. A repository override
  // naming the same image is still refused: otherwise an `image.yml` could point at the
  // orchestrator's own sessions app. Deliberately not a `registry.fly.io/` prefix for the
  // same reason.
  if (result.source === "default" && result.image === stampedFlyRunnerImage()) return;
  const err = new RunnerImageNotAllowedError(result.image, owner, allowedPrefixList(owner, extra), repo);
  console.warn(`[repo-image] ${err.message}`);
  throw err;
}

export async function resolveSessionImage(
  input: ResolveSessionImageInput,
): Promise<ResolveSessionImageResult> {
  const { owner, repo, token, defaultImage } = input;
  const fetchImpl = input.fetchImpl ?? fetch;
  const now = (input.nowMs ?? Date.now)();

  const cacheKey = `${owner}/${repo}`;
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    // A default is not a property of the repository: Fly launches pass the stamped image and
    // GitHub Actions dispatches pass the GitHub one for the same repo, so rebuild a cached
    // default from this call. An override is the repository's own choice and stays cached.
    const hit = { image: cached.source === "default" ? defaultImage : cached.image, source: cached.source };
    assertRunnerImageAllowed(hit, owner, repo);
    return hit;
  }

  const result = await fetchImage(owner, repo, token, defaultImage, fetchImpl);
  cache.set(cacheKey, { expiresAt: now + CACHE_TTL_MS, ...result });
  assertRunnerImageAllowed(result, owner, repo);
  return result;
}

async function fetchImage(
  owner: string,
  repo: string,
  token: string,
  defaultImage: string,
  fetchImpl: typeof fetch,
): Promise<ResolveSessionImageResult> {
  const url = `https://api.github.com/repos/${owner}/${repo}/contents/.ai-implement/image.yml`;
  let res: Response;
  try {
    res = await fetchImpl(url, {
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "linear-dispatch-worker",
        Authorization: `Bearer ${token}`,
      },
    });
  } catch (err) {
    console.warn(`[repo-image] ${owner}/${repo}: fetch failed (${err instanceof Error ? err.message : String(err)}); using default image`);
    return { image: defaultImage, source: "default" };
  }

  if (res.status === 404) {
    return { image: defaultImage, source: "default" };
  }
  if (!res.ok) {
    console.warn(`[repo-image] ${owner}/${repo}: image.yml lookup returned HTTP ${res.status}; using default image`);
    return { image: defaultImage, source: "default" };
  }

  let body: { content?: string; encoding?: string; type?: string };
  try {
    body = (await res.json()) as typeof body;
  } catch (err) {
    console.warn(`[repo-image] ${owner}/${repo}: image.yml response was not JSON; using default image`);
    return { image: defaultImage, source: "default" };
  }

  if (body.type !== "file" || body.encoding !== "base64" || !body.content) {
    console.warn(`[repo-image] ${owner}/${repo}: image.yml was not a file blob; using default image`);
    return { image: defaultImage, source: "default" };
  }

  const yamlText = Buffer.from(body.content, "base64").toString("utf8");
  const match = yamlText.match(IMAGE_KEY_RE);
  if (!match) {
    console.warn(`[repo-image] ${owner}/${repo}: image.yml has no "image:" key; using default image`);
    return { image: defaultImage, source: "default" };
  }

  const candidate = match[1];
  if (!VALID_IMAGE_RE.test(candidate)) {
    console.warn(`[repo-image] ${owner}/${repo}: image.yml "image: ${candidate}" failed validation (expected host/name:tag); using default image`);
    return { image: defaultImage, source: "default" };
  }

  return { image: candidate, source: "override" };
}

const DEFAULT_RUNNER_IMAGE = "ghcr.io/builddownai/ai-implement-runner:latest";
const NEXT_RUNNER_IMAGE = "ghcr.io/builddownai/ai-implement-runner:next";

/**
 * The default image a Fly launch boots on.
 *
 * An orchestrator image built on Fly stamps the runner image it pairs with in
 * `AI_IMPLEMENT_FLY_RUNNER_IMAGE`. Fly can pull it; GitHub Actions cannot reach Fly's
 * registry, so only Fly launches pass the result of this function. It substitutes for the
 * built-in channel images only: an operator-selected image (`AI_IMPLEMENT_RUNNER_IMAGE` or
 * `SESSION_IMAGE`) wins, and a per-repo `.ai-implement/image.yml` override always wins.
 *
 * The comparison is on the image name, not on which variable set it, because an
 * installation can set the image variable to a built-in channel image. With no stamp the
 * default comes back unchanged.
 */
export function flyRunnerImage(defaultImage: string): string {
  const stamped = stampedFlyRunnerImage();
  if (!stamped) return defaultImage;
  return defaultImage === DEFAULT_RUNNER_IMAGE || defaultImage === NEXT_RUNNER_IMAGE
    ? stamped
    : defaultImage;
}

/**
 * State of the deprecated SESSION_IMAGE env var relative to its replacement:
 * - `unused`   — SESSION_IMAGE is not set; nothing to warn about.
 * - `active`   — SESSION_IMAGE is set and in use (AI_IMPLEMENT_RUNNER_IMAGE unset).
 * - `shadowed` — both are set, so SESSION_IMAGE is ignored in favour of the new var.
 */
export type SessionImageStatus = "unused" | "active" | "shadowed";

export interface DefaultRunnerImageResult {
  image: string;
  /**
   * True when an explicit orchestrator-wide default was set via either env var
   * (AI_IMPLEMENT_RUNNER_IMAGE or the legacy SESSION_IMAGE), vs the built-in
   * fallback. Drives whether the resolved image is forwarded to GitHub Actions
   * dispatches (see {@link selectRunnerImageInput}).
   */
  explicit: boolean;
  /**
   * True when no image variable is set and the image was derived from the
   * `testing` source-branch stamp (`AI_IMPLEMENT_SOURCE_BRANCH`), i.e. `:next`.
   */
  channelDefault: boolean;
  sessionImageStatus: SessionImageStatus;
}

/**
 * Resolves the orchestrator-wide default runner image, preferring the
 * mode-agnostic AI_IMPLEMENT_RUNNER_IMAGE and falling back to the legacy
 * (deprecated) SESSION_IMAGE, then the upstream BuildDownAI image. The
 * returned status lets the caller emit a deprecation warning whose wording
 * distinguishes "rename it" (active) from "it's ignored" (shadowed).
 */
export function resolveDefaultRunnerImage(
  env: Pick<
    NodeJS.ProcessEnv,
    "AI_IMPLEMENT_RUNNER_IMAGE" | "SESSION_IMAGE" | "AI_IMPLEMENT_SOURCE_BRANCH"
  >,
): DefaultRunnerImageResult {
  const hasNew = Boolean(env.AI_IMPLEMENT_RUNNER_IMAGE);
  const hasLegacy = Boolean(env.SESSION_IMAGE);
  const sessionImageStatus: SessionImageStatus = !hasLegacy
    ? "unused"
    : hasNew
      ? "shadowed"
      : "active";
  const explicit = hasNew || hasLegacy;
  const channelDefault = !explicit && env.AI_IMPLEMENT_SOURCE_BRANCH?.trim() === "testing";
  return {
    image:
      env.AI_IMPLEMENT_RUNNER_IMAGE ||
      env.SESSION_IMAGE ||
      (channelDefault ? NEXT_RUNNER_IMAGE : DEFAULT_RUNNER_IMAGE),
    explicit,
    channelDefault,
    sessionImageStatus,
  };
}

/**
 * Decides whether a resolved image should be forwarded to a target workflow as
 * the `runner_image` workflow_dispatch input.
 *
 * We only forward when the image represents an *explicit* choice:
 *   - a per-repo `.ai-implement/image.yml` override (source === "override"), or
 *   - an explicit orchestrator-wide default (AI_IMPLEMENT_RUNNER_IMAGE or the
 *     legacy SESSION_IMAGE), or the `:next` default a testing orchestrator
 *     derives from its source-branch stamp, surfaced as `runnerImageExplicit`.
 *
 * When neither is true the resolved image is just the built-in fallback, so we
 * return `undefined` and let the target workflow keep its own resolution
 * (its own `.ai-implement/image.yml`, the `AI_IMPLEMENT_RUNNER_IMAGE` repo/org
 * variable, then its built-in default). This keeps repos that pin via that
 * variable from being silently overridden by the orchestrator's default.
 */
export function selectRunnerImageInput(opts: {
  resolved: ResolveSessionImageResult;
  runnerImageExplicit: boolean;
}): string | undefined {
  if (opts.resolved.source === "override" || opts.runnerImageExplicit) {
    return opts.resolved.image;
  }
  return undefined;
}

/**
 * Resolves the runner image to forward on an orchestrator-initiated workflow
 * dispatch: resolve the per-repo `.ai-implement/image.yml` override (falling
 * back to the orchestrator default), then decide whether it should be forwarded
 * as the `runner_image` workflow_dispatch input (only on an explicit override or
 * an explicitly-set orchestrator default — see {@link selectRunnerImageInput}).
 *
 * Returns the image string to forward, or `undefined` to leave the target
 * workflow's own image resolution in place. Both the implementation and planning
 * GitHub Actions dispatch paths share this so a testing orchestrator pinned to
 * `:next` steers both phases, and a per-repo image pin is honored for both.
 */
export async function resolveRunnerImageForDispatch(opts: {
  owner: string;
  repo: string;
  token: string;
  defaultImage: string;
  runnerImageExplicit: boolean;
  /** Injected for tests. Defaults to the global `fetch` via resolveSessionImage. */
  fetchImpl?: typeof fetch;
}): Promise<string | undefined> {
  const resolved = await resolveSessionImage({
    owner: opts.owner,
    repo: opts.repo,
    token: opts.token,
    defaultImage: opts.defaultImage,
    fetchImpl: opts.fetchImpl,
  });
  return selectRunnerImageInput({ resolved, runnerImageExplicit: opts.runnerImageExplicit });
}

// Strip ":tag" or "@digest" from an image ref, leaving the bare registry/name.
// Returns null when the image has no slash (not a valid ref) or no tag/digest.
export function stripImageTag(image: string): string | null {
  const firstSlash = image.indexOf("/");
  if (firstSlash === -1) return null;
  const atIdx = image.indexOf("@", firstSlash);
  if (atIdx !== -1) return image.slice(0, atIdx);
  const colonIdx = image.lastIndexOf(":");
  if (colonIdx <= firstSlash) return null;
  return image.slice(0, colonIdx);
}

// Parse "host/path:tag" into its components. Returns null on invalid format.
function parseImageRef(image: string): { host: string; name: string; tag: string } | null {
  const firstSlash = image.indexOf("/");
  if (firstSlash === -1) return null;
  const host = image.slice(0, firstSlash);
  const rest = image.slice(firstSlash + 1);
  const colonIdx = rest.lastIndexOf(":");
  if (colonIdx === -1) return null;
  return { host, name: rest.slice(0, colonIdx), tag: rest.slice(colonIdx + 1) };
}

// Every media type a channel tag may resolve to: an image index or a single image,
// in OCI or Docker form. GHCR answers an OCI image index with 404 unless the request
// accepts that type, so leaving the index types out makes the read fail wholesale.
// The same four types are listed in deploy-availability.ts (`MANIFEST_TYPES`).
const CHANNEL_MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

// The provenance layer is selected by its SLSA predicate annotation, not by its
// in-toto media type, because an SBOM attestation uses that media type too.
const SLSA_PROVENANCE_PREFIX = "https://slsa.dev/provenance/";
const ATTESTATION_ANNOTATION = "vnd.docker.reference.type";
const PREDICATE_TYPE_ANNOTATION = "in-toto.io/predicate-type";
// `$` alone also matches before a final line terminator, so the length check is
// what makes "exactly 40 hex characters" strict.
const COMMIT_RE = /^[0-9a-f]{40}$/i;
const isCommitRevision = (revision: unknown): revision is string =>
  typeof revision === "string" && revision.length === 40 && COMMIT_RE.test(revision);

type ManifestEntry = {
  digest?: unknown;
  platform?: { os?: unknown; architecture?: unknown };
  annotations?: Record<string, unknown>;
};

type Manifest = {
  manifests?: unknown;
  config?: { digest?: unknown };
  layers?: unknown;
};

function isManifestEntry(value: unknown): value is ManifestEntry {
  return typeof value === "object" && value !== null;
}

function isAttestationEntry(entry: ManifestEntry): boolean {
  return entry.annotations?.[ATTESTATION_ANNOTATION] === "attestation-manifest";
}

/** The index entry a run would execute: a Linux image that is not the attestation's `unknown/unknown` stub. */
function isLinuxImageEntry(entry: ManifestEntry): boolean {
  return entry.platform?.os === "linux" && entry.platform?.architecture !== "unknown";
}

function isProvenanceLayer(layer: ManifestEntry): boolean {
  const predicateType = layer.annotations?.[PREDICATE_TYPE_ANNOTATION];
  return typeof predicateType === "string" && predicateType.startsWith(SLSA_PROVENANCE_PREFIX);
}

function labelCommit(labels: Record<string, unknown> | null | undefined): string | null {
  if (!labels || typeof labels !== "object") return null;
  const revision = labels["org.opencontainers.image.revision"];
  if (typeof revision === "string" && revision) return revision;
  const stamp = labels["AI_IMPLEMENT_SOURCE_COMMIT"];
  if (typeof stamp === "string" && stamp) return stamp;
  return null;
}

/**
 * Resolves the source commit baked into a runner channel image. The channel tag
 * is usually an OCI image index, so the commit comes from the SLSA provenance
 * attestation the build publishes (`vcs.revision`); a missing or unusable
 * attestation falls back to the OCI config labels, which `Dockerfile.session`
 * does not currently set.
 *
 * Checks `org.opencontainers.image.revision` first (OCI standard), then falls
 * back to the custom `AI_IMPLEMENT_SOURCE_COMMIT` label. A missing value or
 * registry failure both yield null — the tool degrades gracefully in both cases.
 *
 * One anonymous registry token and one timeout budget cover every request.
 */
export async function resolveChannelCommit(
  imageBase: string,
  channelTag: string,
  fetchImpl?: typeof fetch,
  timeoutMs = 10_000,
): Promise<string | null> {
  const fetchFn = fetchImpl ?? fetch;
  const imageRef = `${imageBase}:${channelTag}`;
  const parsed = parseImageRef(imageRef);
  if (!parsed) return null;
  const { host, name, tag } = parsed;
  const manifestUrl = `https://${host}/v2/${name}/manifests/${tag}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let token: string | null = null;

  const getJson = async (url: string, accept?: string): Promise<unknown> => {
    // An exhausted budget aborts the fallback too, matching a real fetch, which
    // rejects every request carrying an aborted signal.
    if (controller.signal.aborted) throw new Error("channel lookup aborted");
    const headers: Record<string, string> = {};
    if (accept) headers["Accept"] = accept;
    if (token) headers["Authorization"] = `Bearer ${token}`;
    const res = await fetchFn(url, { headers, signal: controller.signal });
    if (controller.signal.aborted) throw new Error("channel lookup aborted");
    if (!res.ok) throw new Error(`registry returned HTTP ${res.status} for ${url}`);
    return res.json();
  };

  const readConfigLabels = async (imageManifest: Manifest): Promise<string | null> => {
    // Parse the image manifest to get the config blob digest.
    const configDigest = imageManifest?.config?.digest;
    if (typeof configDigest !== "string") return null;

    const config = (await getJson(
      `https://${host}/v2/${name}/blobs/${configDigest}`,
    )) as { config?: { Labels?: Record<string, unknown> | null } };
    return labelCommit(config?.config?.Labels);
  };

  const readAttestationCommit = async (indexEntries: ManifestEntry[]): Promise<string | null> => {
    const attestation = indexEntries.find(isAttestationEntry);
    if (!attestation || typeof attestation.digest !== "string") return null;

    const attestationManifest = (await getJson(
      `https://${host}/v2/${name}/manifests/${attestation.digest}`,
      CHANNEL_MANIFEST_ACCEPT,
    )) as Manifest;
    const layers = Array.isArray(attestationManifest?.layers)
      ? attestationManifest.layers.filter(isManifestEntry)
      : [];
    const provenance = layers.find(isProvenanceLayer);
    if (!provenance || typeof provenance.digest !== "string") return null;

    const statement = (await getJson(
      `https://${host}/v2/${name}/blobs/${provenance.digest}`,
    )) as {
      predicate?: {
        runDetails?: {
          metadata?: { buildkit_metadata?: { vcs?: { revision?: unknown } } };
        };
      };
    };
    const revision = statement?.predicate?.runDetails?.metadata?.buildkit_metadata?.vcs?.revision;
    return isCommitRevision(revision) ? revision : null;
  };

  try {
    let res = await fetchFn(manifestUrl, {
      headers: { Accept: CHANNEL_MANIFEST_ACCEPT },
      signal: controller.signal,
    });

    if (res.status === 401) {
      const wwwAuth = res.headers.get("www-authenticate") ?? "";
      const realmMatch = wwwAuth.match(/realm="([^"]+)"/);
      const serviceMatch = wwwAuth.match(/service="([^"]+)"/);
      const scopeMatch = wwwAuth.match(/scope="([^"]+)"/);
      if (!realmMatch) return null;

      const params = new URLSearchParams();
      if (serviceMatch) params.set("service", serviceMatch[1]);
      if (scopeMatch) params.set("scope", scopeMatch[1]);
      const tokenRes = await fetchFn(`${realmMatch[1]}?${params}`, { signal: controller.signal });
      if (!tokenRes.ok) return null;
      const { token: bearerToken } = (await tokenRes.json()) as { token?: string };
      if (!bearerToken) return null;
      token = bearerToken;

      res = await fetchFn(manifestUrl, {
        headers: { Accept: CHANNEL_MANIFEST_ACCEPT, Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
    }

    if (!res.ok) return null;

    const manifest = (await res.json()) as Manifest;

    // A single image keeps the label read; an index needs a per-image manifest first.
    // `await` keeps the timeout alive until the read finishes: the `finally` below
    // clears it when this block is left, which for a bare `return promise` would be
    // before the promise settles.
    if (!Array.isArray(manifest.manifests)) {
      return await readConfigLabels(manifest);
    }

    const entries = manifest.manifests.filter(isManifestEntry);

    // The index's attestation entry names a manifest whose layer is the SLSA
    // provenance statement. Every failure here is local, so the label fallback
    // still runs; only a registry or label-path error gives null.
    let attestationCommit: string | null = null;
    try {
      attestationCommit = await readAttestationCommit(entries);
    } catch {
      attestationCommit = null;
    }
    if (attestationCommit) return attestationCommit;
    if (controller.signal.aborted) return null;

    const linuxEntry = entries.find(isLinuxImageEntry);
    if (!linuxEntry || typeof linuxEntry.digest !== "string") return null;
    const linuxManifest = (await getJson(
      `https://${host}/v2/${name}/manifests/${linuxEntry.digest}`,
      CHANNEL_MANIFEST_ACCEPT,
    )) as Manifest;
    return await readConfigLabels(linuxManifest);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
