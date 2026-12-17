import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveSessionImage, resolveDefaultRunnerImage, selectRunnerImageInput, resolveRunnerImageForDispatch, resolveChannelCommit, stripImageTag, isRunnerImageAllowed, flyRunnerImage, RunnerImageNotAllowedError, __clearRepoImageCacheForTests } from "../repo-image.js";
import * as settings from "../orchestrator-settings.js";
import { fakeFetch, hangUntilAborted, type FakeFetch, type Reply, type Routes } from "./helpers/fake-fetch.js";
import { githubError, githubFile } from "./helpers/replies/github.js";

const DEFAULT_IMAGE = "ghcr.io/builddownai/ai-implement-runner:latest";

/** GitHub's contents API answering for acme/widgets' `.ai-implement/image.yml`. */
function imageYml(reply: Reply): FakeFetch {
  return fakeFetch({ "GET /repos/acme/widgets/contents/.ai-implement/image.yml": reply });
}

describe("resolveSessionImage", () => {
  beforeEach(() => {
    __clearRepoImageCacheForTests();
  });

  it("returns the override when image.yml has a valid image:", async () => {
    const github = imageYml(githubFile("image: ghcr.io/acme/my-runner:v3\n"));
    const result = await resolveSessionImage({
      owner: "acme",
      repo: "widgets",
      token: "ghs_xxx",
      defaultImage: DEFAULT_IMAGE,
      fetchImpl: github.fetch,
    });
    expect(result).toEqual({ image: "ghcr.io/acme/my-runner:v3", source: "override" });
    expect(github.calls).toHaveLength(1);
  });

  it("returns the default when the file is 404", async () => {
    const github = imageYml({ status: 404, text: "Not Found" });
    const result = await resolveSessionImage({
      owner: "acme",
      repo: "widgets",
      token: "ghs_xxx",
      defaultImage: DEFAULT_IMAGE,
      fetchImpl: github.fetch,
    });
    expect(result).toEqual({ image: DEFAULT_IMAGE, source: "default" });
  });

  it("returns the default when YAML is malformed (no image: key)", async () => {
    const github = imageYml(githubFile("something: else\n"));
    const result = await resolveSessionImage({
      owner: "acme",
      repo: "widgets",
      token: "ghs_xxx",
      defaultImage: DEFAULT_IMAGE,
      fetchImpl: github.fetch,
    });
    expect(result).toEqual({ image: DEFAULT_IMAGE, source: "default" });
  });

  it("returns the default when image: value fails validation (whitespace)", async () => {
    const github = imageYml(githubFile("image: not a valid image\n"));
    const result = await resolveSessionImage({
      owner: "acme",
      repo: "widgets",
      token: "ghs_xxx",
      defaultImage: DEFAULT_IMAGE,
      fetchImpl: github.fetch,
    });
    expect(result).toEqual({ image: DEFAULT_IMAGE, source: "default" });
  });

  it("returns the default when image: value lacks a tag (no colon)", async () => {
    const github = imageYml(githubFile("image: ghcr.io/acme/runner\n"));
    const result = await resolveSessionImage({
      owner: "acme",
      repo: "widgets",
      token: "ghs_xxx",
      defaultImage: DEFAULT_IMAGE,
      fetchImpl: github.fetch,
    });
    expect(result).toEqual({ image: DEFAULT_IMAGE, source: "default" });
  });

  it("accepts digest references (@sha256:...)", async () => {
    const digestRef =
      "ghcr.io/acme/my-runner@sha256:deadbeefcafebabe0000000000000000000000000000000000000000000000ab";
    const github = imageYml(githubFile(`image: ${digestRef}\n`));
    const result = await resolveSessionImage({
      owner: "acme",
      repo: "widgets",
      token: "ghs_xxx",
      defaultImage: DEFAULT_IMAGE,
      fetchImpl: github.fetch,
    });
    expect(result).toEqual({ image: digestRef, source: "override" });
  });

  it("ignores other keys in the YAML", async () => {
    const github = imageYml(githubFile("image: ghcr.io/acme/my-runner:v3\napt: [terraform]\nfuture_knob: 42\n"));
    const result = await resolveSessionImage({
      owner: "acme",
      repo: "widgets",
      token: "ghs_xxx",
      defaultImage: DEFAULT_IMAGE,
      fetchImpl: github.fetch,
    });
    expect(result).toEqual({ image: "ghcr.io/acme/my-runner:v3", source: "override" });
  });

  it("caches results for 60 seconds per owner/repo", async () => {
    const github = imageYml(githubFile("image: ghcr.io/acme/my-runner:v3\n"));
    await resolveSessionImage({
      owner: "acme",
      repo: "widgets",
      token: "ghs_xxx",
      defaultImage: DEFAULT_IMAGE,
      fetchImpl: github.fetch,
    });
    await resolveSessionImage({
      owner: "acme",
      repo: "widgets",
      token: "ghs_xxx",
      defaultImage: DEFAULT_IMAGE,
      fetchImpl: github.fetch,
    });
    expect(github.calls).toHaveLength(1);
  });

  it("does not cache 404s forever — negative result is also cached for TTL but returns default", async () => {
    const github = imageYml({ status: 404, text: "Not Found" });
    const a = await resolveSessionImage({
      owner: "acme",
      repo: "widgets",
      token: "ghs_xxx",
      defaultImage: DEFAULT_IMAGE,
      fetchImpl: github.fetch,
    });
    const b = await resolveSessionImage({
      owner: "acme",
      repo: "widgets",
      token: "ghs_xxx",
      defaultImage: DEFAULT_IMAGE,
      fetchImpl: github.fetch,
    });
    expect(a).toEqual({ image: DEFAULT_IMAGE, source: "default" });
    expect(b).toEqual({ image: DEFAULT_IMAGE, source: "default" });
    expect(github.calls).toHaveLength(1);
  });

  it("returns the default and does not throw when the API returns 500", async () => {
    const github = imageYml({ status: 500, text: "Internal Server Error" });
    const result = await resolveSessionImage({
      owner: "acme",
      repo: "widgets",
      token: "ghs_xxx",
      defaultImage: DEFAULT_IMAGE,
      fetchImpl: github.fetch,
    });
    expect(result).toEqual({ image: DEFAULT_IMAGE, source: "default" });
  });
});

describe("resolveDefaultRunnerImage", () => {
  it("prefers AI_IMPLEMENT_RUNNER_IMAGE over SESSION_IMAGE and reports SESSION_IMAGE as shadowed", () => {
    const r = resolveDefaultRunnerImage({
      AI_IMPLEMENT_RUNNER_IMAGE: "ghcr.io/acme/ai-implement-runner:v3",
      SESSION_IMAGE: "ghcr.io/old/legacy:latest",
    });
    expect(r.image).toBe("ghcr.io/acme/ai-implement-runner:v3");
    expect(r.sessionImageStatus).toBe("shadowed");
    expect(r.explicit).toBe(true);
  });

  it("falls back to SESSION_IMAGE and reports it active when AI_IMPLEMENT_RUNNER_IMAGE is unset", () => {
    const r = resolveDefaultRunnerImage({ SESSION_IMAGE: "ghcr.io/acme/runner:1" });
    expect(r.image).toBe("ghcr.io/acme/runner:1");
    expect(r.sessionImageStatus).toBe("active");
    expect(r.explicit).toBe(true);
  });

  it("uses AI_IMPLEMENT_RUNNER_IMAGE with no SESSION_IMAGE warning", () => {
    const r = resolveDefaultRunnerImage({ AI_IMPLEMENT_RUNNER_IMAGE: "ghcr.io/acme/runner:2" });
    expect(r.image).toBe("ghcr.io/acme/runner:2");
    expect(r.sessionImageStatus).toBe("unused");
    expect(r.explicit).toBe(true);
  });

  it("falls back to the upstream image when neither is set", () => {
    const r = resolveDefaultRunnerImage({});
    expect(r.image).toBe("ghcr.io/builddownai/ai-implement-runner:latest");
    expect(r.sessionImageStatus).toBe("unused");
    expect(r.explicit).toBe(false);
  });
});

describe("resolveDefaultRunnerImage source-branch channel", () => {
  const NEXT = "ghcr.io/builddownai/ai-implement-runner:next";
  const LATEST = "ghcr.io/builddownai/ai-implement-runner:latest";

  it("env image set with stamp testing: the env value wins, explicit, not channel-derived", () => {
    const r = resolveDefaultRunnerImage({
      AI_IMPLEMENT_RUNNER_IMAGE: "ghcr.io/acme/runner:pin",
      AI_IMPLEMENT_SOURCE_BRANCH: "testing",
    });
    expect(r).toMatchObject({ image: "ghcr.io/acme/runner:pin", explicit: true, channelDefault: false });
  });

  it("env image set with stamp main or unset: explicit, not channel-derived", () => {
    for (const branch of ["main", undefined]) {
      const r = resolveDefaultRunnerImage({
        AI_IMPLEMENT_RUNNER_IMAGE: "ghcr.io/acme/runner:pin",
        AI_IMPLEMENT_SOURCE_BRANCH: branch,
      });
      expect(r).toMatchObject({ image: "ghcr.io/acme/runner:pin", explicit: true, channelDefault: false });
    }
  });

  it("legacy SESSION_IMAGE with stamp testing: the legacy value wins", () => {
    const r = resolveDefaultRunnerImage({
      SESSION_IMAGE: "ghcr.io/acme/runner:legacy",
      AI_IMPLEMENT_SOURCE_BRANCH: "testing",
    });
    expect(r).toMatchObject({
      image: "ghcr.io/acme/runner:legacy",
      explicit: true,
      channelDefault: false,
      sessionImageStatus: "active",
    });
  });

  it("no env image, stamp testing: derives :next, channelDefault true, explicit false", () => {
    const r = resolveDefaultRunnerImage({ AI_IMPLEMENT_SOURCE_BRANCH: "testing" });
    expect(r).toEqual({
      image: NEXT,
      explicit: false,
      channelDefault: true,
      sessionImageStatus: "unused",
    });
  });

  it("treats a whitespace-padded testing stamp as testing", () => {
    const r = resolveDefaultRunnerImage({ AI_IMPLEMENT_SOURCE_BRANCH: " testing " });
    expect(r).toMatchObject({ image: NEXT, explicit: false, channelDefault: true });
  });

  it("no env image, stamp main: :latest, nothing derived", () => {
    const r = resolveDefaultRunnerImage({ AI_IMPLEMENT_SOURCE_BRANCH: "main" });
    expect(r).toMatchObject({ image: LATEST, explicit: false, channelDefault: false });
  });

  it("no env image, stamp unset, empty, or another value: :latest, nothing derived", () => {
    for (const branch of [undefined, "", "feature/x"]) {
      const r = resolveDefaultRunnerImage({ AI_IMPLEMENT_SOURCE_BRANCH: branch });
      expect(r).toMatchObject({ image: LATEST, explicit: false, channelDefault: false });
    }
  });

  it("forwards the derived :next on a testing orchestrator but nothing on main or unstamped", () => {
    const forwarded = (branch: string | undefined) => {
      const r = resolveDefaultRunnerImage({ AI_IMPLEMENT_SOURCE_BRANCH: branch });
      return selectRunnerImageInput({
        resolved: { image: r.image, source: "default" },
        runnerImageExplicit: r.explicit || r.channelDefault,
      });
    };
    expect(forwarded("testing")).toBe(NEXT);
    expect(forwarded("main")).toBeUndefined();
    expect(forwarded(undefined)).toBeUndefined();
  });

  it("a per-repo image.yml override beats the derived :next default", async () => {
    __clearRepoImageCacheForTests();
    const r = resolveDefaultRunnerImage({ AI_IMPLEMENT_SOURCE_BRANCH: "testing" });
    const github = imageYml(githubFile("image: ghcr.io/acme/my-runner:v3\n"));
    const image = await resolveRunnerImageForDispatch({
      owner: "acme",
      repo: "widgets",
      token: "ghs_xxx",
      defaultImage: r.image,
      runnerImageExplicit: r.explicit || r.channelDefault,
      fetchImpl: github.fetch,
    });
    expect(image).toBe("ghcr.io/acme/my-runner:v3");
  });
});

describe("selectRunnerImageInput", () => {
  it("forwards a per-repo override regardless of whether the orchestrator default is explicit", () => {
    const resolved = { image: "ghcr.io/acme/my-runner:v3", source: "override" as const };
    expect(selectRunnerImageInput({ resolved, runnerImageExplicit: false })).toBe(
      "ghcr.io/acme/my-runner:v3",
    );
    expect(selectRunnerImageInput({ resolved, runnerImageExplicit: true })).toBe(
      "ghcr.io/acme/my-runner:v3",
    );
  });

  it("forwards the orchestrator default when a runner image is explicitly set", () => {
    const resolved = { image: "ghcr.io/builddownai/ai-implement-runner:next", source: "default" as const };
    expect(selectRunnerImageInput({ resolved, runnerImageExplicit: true })).toBe(
      "ghcr.io/builddownai/ai-implement-runner:next",
    );
  });

  it("forwards nothing when the image is the implicit default (no explicit env, no override)", () => {
    // Leaving runner_image unset lets the target workflow keep its own resolution
    // (its .ai-implement/image.yml, the AI_IMPLEMENT_RUNNER_IMAGE repo variable, then the
    // built-in default), so repos that pin via that variable are not silently overridden.
    const resolved = { image: DEFAULT_IMAGE, source: "default" as const };
    expect(selectRunnerImageInput({ resolved, runnerImageExplicit: false })).toBeUndefined();
  });
});

// ── flyRunnerImage ────────────────────────────────────────────────────────────

describe("flyRunnerImage", () => {
  const NEXT = "ghcr.io/builddownai/ai-implement-runner:next";
  const STAMP = "registry.fly.io/builddown-sessions:deployment-abc123";

  afterEach(() => vi.unstubAllEnvs());

  it("leaves every default unchanged when the stamp is unset", () => {
    for (const image of [DEFAULT_IMAGE, NEXT, "ghcr.io/acme/runner:v1"]) {
      expect(flyRunnerImage(image)).toBe(image);
    }
  });

  it("leaves the default unchanged when the stamp is empty or whitespace", () => {
    for (const value of ["", "   "]) {
      vi.stubEnv("AI_IMPLEMENT_FLY_RUNNER_IMAGE", value);
      expect(flyRunnerImage(DEFAULT_IMAGE)).toBe(DEFAULT_IMAGE);
      expect(flyRunnerImage(NEXT)).toBe(NEXT);
    }
  });

  it.each([DEFAULT_IMAGE, NEXT])("substitutes the stamp for the built-in channel image %s", (image) => {
    vi.stubEnv("AI_IMPLEMENT_FLY_RUNNER_IMAGE", STAMP);
    expect(flyRunnerImage(image)).toBe(STAMP);
  });

  it("keeps an image the operator chose, because the stamp only replaces a built-in default", () => {
    vi.stubEnv("AI_IMPLEMENT_FLY_RUNNER_IMAGE", STAMP);
    expect(flyRunnerImage("ghcr.io/acme/runner:v1")).toBe("ghcr.io/acme/runner:v1");
    expect(flyRunnerImage("registry.example/runner:pin")).toBe("registry.example/runner:pin");
  });

  it("compares the default image value, so an explicit SESSION_IMAGE naming :next is still substituted", () => {
    vi.stubEnv("AI_IMPLEMENT_FLY_RUNNER_IMAGE", STAMP);
    // SESSION_IMAGE explicitly set to the same string as the built-in :next default.
    expect(flyRunnerImage(resolveDefaultRunnerImage({ SESSION_IMAGE: NEXT }).image)).toBe(STAMP);
  });
});

// ── Fly and GitHub Actions share one cache ───────────────────────────────────

describe("one image cache for Fly and GitHub Actions", () => {
  const STAMP = "registry.fly.io/builddown-sessions:deployment-abc123";
  const flyDefault = () => flyRunnerImage(DEFAULT_IMAGE);
  const flyResolve = (github: FakeFetch) => resolveSessionImage({
    owner: "acme", repo: "widgets", token: "t", defaultImage: flyDefault(), fetchImpl: github.fetch,
  });
  // Explicit forwarding surfaces the resolved default, which is what the GHA workflow would use.
  const ghaResolve = (github: FakeFetch) => resolveRunnerImageForDispatch({
    owner: "acme", repo: "widgets", token: "t", defaultImage: DEFAULT_IMAGE,
    runnerImageExplicit: true, fetchImpl: github.fetch,
  });

  beforeEach(() => {
    __clearRepoImageCacheForTests();
    vi.stubEnv("AI_IMPLEMENT_FLY_RUNNER_IMAGE", STAMP);
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ["Fly first", async (github: FakeFetch) => {
      expect((await flyResolve(github)).image).toBe(STAMP);
      expect(await ghaResolve(github)).toBe(DEFAULT_IMAGE);
    }],
    ["GitHub Actions first", async (github: FakeFetch) => {
      expect(await ghaResolve(github)).toBe(DEFAULT_IMAGE);
      expect((await flyResolve(github)).image).toBe(STAMP);
    }],
  ] as const)("%s: each backend gets its default from one contents fetch", async (_name, run) => {
    const github = imageYml({ status: 404 });
    await run(github);
    expect(github.calls).toHaveLength(1);
  });

  it("a cached repository override still wins for both backends", async () => {
    const github = imageYml(githubFile("image: ghcr.io/acme/my-runner:v3\n"));
    expect((await flyResolve(github)).image).toBe("ghcr.io/acme/my-runner:v3");
    expect(await ghaResolve(github)).toBe("ghcr.io/acme/my-runner:v3");
    expect(github.calls).toHaveLength(1);
  });
});

describe("resolveRunnerImageForDispatch", () => {
  beforeEach(() => {
    __clearRepoImageCacheForTests();
  });

  it("forwards a per-repo override even when the orchestrator default is implicit", async () => {
    const github = imageYml(githubFile("image: ghcr.io/acme/my-runner:v3\n"));
    const image = await resolveRunnerImageForDispatch({
      owner: "acme",
      repo: "widgets",
      token: "ghs_xxx",
      defaultImage: DEFAULT_IMAGE,
      runnerImageExplicit: false,
      fetchImpl: github.fetch,
    });
    expect(image).toBe("ghcr.io/acme/my-runner:v3");
  });

  it("forwards the orchestrator default when it is explicitly set (e.g. testing pinned to :next)", async () => {
    const github = imageYml({ status: 404 }); // no per-repo override
    const image = await resolveRunnerImageForDispatch({
      owner: "acme",
      repo: "widgets",
      token: "ghs_xxx",
      defaultImage: "ghcr.io/builddownai/ai-implement-runner:next",
      runnerImageExplicit: true,
      fetchImpl: github.fetch,
    });
    expect(image).toBe("ghcr.io/builddownai/ai-implement-runner:next");
  });

  it("forwards nothing when neither an override nor an explicit default is set", async () => {
    const github = imageYml({ status: 404 });
    const image = await resolveRunnerImageForDispatch({
      owner: "acme",
      repo: "widgets",
      token: "ghs_xxx",
      defaultImage: DEFAULT_IMAGE,
      runnerImageExplicit: false,
      fetchImpl: github.fetch,
    });
    expect(image).toBeUndefined();
  });
});

// ── stripImageTag ─────────────────────────────────────────────────────────────

describe("stripImageTag", () => {
  it("strips a :tag suffix", () => {
    expect(stripImageTag("ghcr.io/builddownai/ai-implement-runner:latest")).toBe(
      "ghcr.io/builddownai/ai-implement-runner",
    );
  });

  it("strips a @digest suffix", () => {
    expect(
      stripImageTag("ghcr.io/acme/runner@sha256:deadbeef"),
    ).toBe("ghcr.io/acme/runner");
  });

  it("returns null for an image without a tag or digest", () => {
    expect(stripImageTag("ghcr.io/acme/runner")).toBeNull();
  });

  it("returns null for a bare image name without a slash", () => {
    expect(stripImageTag("ubuntu:22.04")).toBeNull();
  });
});

// ── resolveChannelCommit ──────────────────────────────────────────────────────

const MANIFEST = "GET /v2/builddownai/ai-implement-runner/manifests/next";
const CONFIG_BLOB = "GET /v2/builddownai/ai-implement-runner/blobs/sha256:configdigest";
const AUTH_CHALLENGE =
  'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:builddownai/ai-implement-runner:pull"';

/** The registry's two-round-trip OCI label flow: the manifest names the config blob, whose labels carry the commit. */
function registry(overrides: Routes = {}): FakeFetch {
  return fakeFetch({
    [MANIFEST]: { json: { config: { digest: "sha256:configdigest" } } },
    [CONFIG_BLOB]: { json: { config: { Labels: { "org.opencontainers.image.revision": "abc1234567890" } } } },
    ...overrides,
  });
}

/** A registry that answers the manifest with a 401 challenge until a bearer token from its token endpoint is sent. */
function challengingRegistry(): FakeFetch {
  return registry({
    [MANIFEST]: ({ headers }) =>
      headers.has("authorization")
        ? { json: { config: { digest: "sha256:configdigest" } } }
        : { status: 401, json: {}, headers: { "www-authenticate": AUTH_CHALLENGE } },
    "GET /token": { json: { token: "test-token" } },
  });
}

describe("resolveChannelCommit", () => {
  const IMAGE_BASE = "ghcr.io/builddownai/ai-implement-runner";
  const CHANNEL_TAG = "next";

  it("returns SHA from org.opencontainers.image.revision label (happy path)", async () => {
    const ghcr = registry();
    const result = await resolveChannelCommit(IMAGE_BASE, CHANNEL_TAG, ghcr.fetch);
    expect(result).toBe("abc1234567890");
  });

  it("falls back to AI_IMPLEMENT_SOURCE_COMMIT label when revision is absent", async () => {
    const ghcr = registry({ [CONFIG_BLOB]: { json: { config: { Labels: { AI_IMPLEMENT_SOURCE_COMMIT: "fallbacksha" } } } } });
    const result = await resolveChannelCommit(IMAGE_BASE, CHANNEL_TAG, ghcr.fetch);
    expect(result).toBe("fallbacksha");
  });

  it("returns null when both labels are absent", async () => {
    const ghcr = registry({ [CONFIG_BLOB]: { json: { config: { Labels: { unrelated: "value" } } } } });
    const result = await resolveChannelCommit(IMAGE_BASE, CHANNEL_TAG, ghcr.fetch);
    expect(result).toBeNull();
  });

  it("returns null when config has no Labels field", async () => {
    const ghcr = registry({ [CONFIG_BLOB]: { json: { config: {} } } });
    const result = await resolveChannelCommit(IMAGE_BASE, CHANNEL_TAG, ghcr.fetch);
    expect(result).toBeNull();
  });

  it("handles auth challenge: 401 → token fetch → retry manifest with Bearer", async () => {
    const ghcr = challengingRegistry();
    const result = await resolveChannelCommit(IMAGE_BASE, CHANNEL_TAG, ghcr.fetch);
    expect(result).toBe("abc1234567890");
    // Should have called: manifest (401), token, manifest (200), config blob = 4 calls
    expect(ghcr.calls.map((c) => `${c.method} ${c.path}`)).toEqual([MANIFEST, "GET /token", MANIFEST, CONFIG_BLOB]);
    expect(ghcr.calls[2].headers.get("authorization")).toBe("Bearer test-token");
  });

  it("returns null when 401 has no www-authenticate realm", async () => {
    const ghcr = fakeFetch({ [MANIFEST]: { status: 401, json: {} } });
    const result = await resolveChannelCommit(IMAGE_BASE, CHANNEL_TAG, ghcr.fetch);
    expect(result).toBeNull();
  });

  it("returns null on manifest 404", async () => {
    const ghcr = registry({ [MANIFEST]: { status: 404, json: {} } });
    const result = await resolveChannelCommit(IMAGE_BASE, CHANNEL_TAG, ghcr.fetch);
    expect(result).toBeNull();
  });

  it("returns null on network error (fetch throws)", async () => {
    const ghcr = fakeFetch({
      [MANIFEST]: () => {
        throw new Error("ECONNREFUSED");
      },
    });
    const result = await resolveChannelCommit(IMAGE_BASE, CHANNEL_TAG, ghcr.fetch);
    expect(result).toBeNull();
  });

  it("returns null when manifest JSON has no config digest", async () => {
    const ghcr = registry({ [MANIFEST]: { json: { schemaVersion: 2 } } });
    const result = await resolveChannelCommit(IMAGE_BASE, CHANNEL_TAG, ghcr.fetch);
    expect(result).toBeNull();
  });

  it("returns null on config blob fetch failure", async () => {
    const ghcr = registry({ [CONFIG_BLOB]: { status: 500, json: {} } });
    const result = await resolveChannelCommit(IMAGE_BASE, CHANNEL_TAG, ghcr.fetch);
    expect(result).toBeNull();
  });

  it("returns null when config json() throws (malformed JSON)", async () => {
    const ghcr = registry({ [CONFIG_BLOB]: { text: "{ not json" } });
    const result = await resolveChannelCommit(IMAGE_BASE, CHANNEL_TAG, ghcr.fetch);
    expect(result).toBeNull();
  });

  it("returns null when imageBase has no slash (unparseable ref)", async () => {
    const ghcr = fakeFetch({});
    const result = await resolveChannelCommit("ubuntu", "next", ghcr.fetch);
    expect(result).toBeNull();
    expect(ghcr.calls).toHaveLength(0);
  });

  it("passes AbortSignal to every fetch call", async () => {
    const ghcr = challengingRegistry();
    await resolveChannelCommit(IMAGE_BASE, CHANNEL_TAG, ghcr.fetch);
    expect(ghcr.calls).toHaveLength(4);
    for (const call of ghcr.calls) {
      expect(call.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it("returns null when registry hangs and the timeout fires", async () => {
    vi.useFakeTimers();
    const ghcr = fakeFetch({ [MANIFEST]: hangUntilAborted });

    const resultPromise = resolveChannelCommit(IMAGE_BASE, CHANNEL_TAG, ghcr.fetch, 5_000);
    await vi.advanceTimersByTimeAsync(5_001);
    const result = await resultPromise;
    expect(result).toBeNull();
    vi.useRealTimers();
  });
});

// ── resolveChannelCommit: OCI image index ────────────────────────────────────

describe("resolveChannelCommit on an image index", () => {
  const IMAGE_BASE = "ghcr.io/builddownai/ai-implement-runner";
  const CHANNEL_TAG = "next";

  const ATTESTATION_MANIFEST =
    "GET /v2/builddownai/ai-implement-runner/manifests/sha256:attestationdigest";
  const UNKNOWN_MANIFEST =
    "GET /v2/builddownai/ai-implement-runner/manifests/sha256:unknowndigest";
  const UNKNOWN_CONFIG_BLOB =
    "GET /v2/builddownai/ai-implement-runner/blobs/sha256:unknownconfig";
  const LINUX_MANIFEST =
    "GET /v2/builddownai/ai-implement-runner/manifests/sha256:linuxdigest";
  const LINUX_CONFIG_BLOB =
    "GET /v2/builddownai/ai-implement-runner/blobs/sha256:linuxconfig";
  const PROVENANCE_BLOB =
    "GET /v2/builddownai/ai-implement-runner/blobs/sha256:provenanceblob";
  const SBOM_BLOB_PATH = "/v2/builddownai/ai-implement-runner/blobs/sha256:sbomblob";

  const PROVENANCE_SHA = "da3e7e3f35ef3a8c7755fe82f2f28b8abc245c03";
  const LINUX_SHA = "0123456789abcdef0123456789abcdef01234567";
  const UNKNOWN_SHA = "ffffffffffffffffffffffffffffffffffffffff";

  const ALL_MANIFEST_TYPES = [
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.docker.distribution.manifest.v2+json",
  ];

  const ATTESTATION_ENTRY = {
    digest: "sha256:attestationdigest",
    platform: { os: "unknown", architecture: "unknown" },
    annotations: { "vnd.docker.reference.type": "attestation-manifest" },
  };
  // An `unknown/unknown` entry that is not the attestation, ahead of the Linux image:
  // the fallback must skip it rather than read its config.
  const UNKNOWN_ENTRY = {
    digest: "sha256:unknowndigest",
    platform: { os: "unknown", architecture: "unknown" },
  };
  const LINUX_ENTRY = {
    digest: "sha256:linuxdigest",
    platform: { os: "linux", architecture: "amd64" },
  };

  const SBOM_LAYER = {
    digest: "sha256:sbomblob",
    mediaType: "application/vnd.in-toto+json",
    annotations: { "in-toto.io/predicate-type": "https://spdx.dev/Document" },
  };
  const PROVENANCE_LAYER = {
    digest: "sha256:provenanceblob",
    mediaType: "application/vnd.in-toto+json",
    annotations: { "in-toto.io/predicate-type": "https://slsa.dev/provenance/v1" },
  };

  function provenanceStatement(revision: unknown) {
    return {
      predicateType: "https://slsa.dev/provenance/v1",
      predicate: { runDetails: { metadata: { buildkit_metadata: { vcs: { revision } } } } },
    };
  }

  /** The channel tag answers an OCI image index; the attestation manifest names an SBOM layer, then a provenance layer. */
  function indexRegistry(
    opts: {
      entries?: unknown[];
      attestation?: Reply;
      provenance?: Reply;
      linuxLabels?: Record<string, unknown>;
      extra?: Routes;
    } = {},
  ): FakeFetch {
    return fakeFetch({
      [MANIFEST]: { json: { manifests: opts.entries ?? [ATTESTATION_ENTRY, UNKNOWN_ENTRY, LINUX_ENTRY] } },
      [ATTESTATION_MANIFEST]: opts.attestation ?? { json: { layers: [SBOM_LAYER, PROVENANCE_LAYER] } },
      [PROVENANCE_BLOB]: opts.provenance ?? { json: provenanceStatement(PROVENANCE_SHA) },
      [UNKNOWN_MANIFEST]: { json: { config: { digest: "sha256:unknownconfig" } } },
      [UNKNOWN_CONFIG_BLOB]: {
        json: { config: { Labels: { "org.opencontainers.image.revision": UNKNOWN_SHA } } },
      },
      [LINUX_MANIFEST]: { json: { config: { digest: "sha256:linuxconfig" } } },
      [LINUX_CONFIG_BLOB]: {
        json: {
          config: {
            Labels: opts.linuxLabels ?? { "org.opencontainers.image.revision": LINUX_SHA },
          },
        },
      },
      ...opts.extra,
    });
  }

  function challengingIndexRegistry(): FakeFetch {
    return indexRegistry({
      extra: {
        [MANIFEST]: ({ headers }) =>
          headers.has("authorization")
            ? { json: { manifests: [ATTESTATION_ENTRY, UNKNOWN_ENTRY, LINUX_ENTRY] } }
            : { status: 401, json: {}, headers: { "www-authenticate": AUTH_CHALLENGE } },
        "GET /token": { json: { token: "test-token" } },
      },
    });
  }

  it("returns the SLSA provenance revision from the attestation, skipping the SBOM in-toto layer", async () => {
    const ghcr = indexRegistry();
    await expect(resolveChannelCommit(IMAGE_BASE, CHANNEL_TAG, ghcr.fetch)).resolves.toBe(PROVENANCE_SHA);
    // The SBOM layer is in-toto too, so selection is by the SLSA predicate annotation.
    expect(ghcr.calls.map((c) => c.path)).not.toContain(SBOM_BLOB_PATH);
  });

  it("accepts all four manifest media types on the index and attestation reads", async () => {
    const ghcr = indexRegistry();
    await resolveChannelCommit(IMAGE_BASE, CHANNEL_TAG, ghcr.fetch);
    const manifestReads = ghcr.calls.filter(
      (c) => c.path === "/v2/builddownai/ai-implement-runner/manifests/next"
        || c.path === "/v2/builddownai/ai-implement-runner/manifests/sha256:attestationdigest",
    );
    expect(manifestReads).toHaveLength(2);
    for (const call of manifestReads) {
      const accept = call.headers.get("accept") ?? "";
      for (const type of ALL_MANIFEST_TYPES) expect(accept).toContain(type);
    }
  });

  it.each([
    [
      "no attestation entry",
      () => indexRegistry({ entries: [UNKNOWN_ENTRY, LINUX_ENTRY] }),
    ],
    [
      "an attestation entry with no digest",
      () => indexRegistry({ entries: [{ ...ATTESTATION_ENTRY, digest: undefined }, UNKNOWN_ENTRY, LINUX_ENTRY] }),
    ],
    [
      "no provenance layer (SBOM only)",
      () => indexRegistry({ attestation: { json: { layers: [SBOM_LAYER] } } }),
    ],
    [
      "an attestation manifest HTTP error",
      () => indexRegistry({ extra: { [ATTESTATION_MANIFEST]: { status: 500, json: {} } } }),
    ],
    [
      "an attestation manifest fetch that throws",
      () => indexRegistry({
        extra: {
          [ATTESTATION_MANIFEST]: () => {
            throw new Error("ECONNRESET");
          },
        },
      }),
    ],
    [
      "an attestation manifest with malformed JSON",
      () => indexRegistry({ extra: { [ATTESTATION_MANIFEST]: { text: "{ not json" } } }),
    ],
    [
      "a provenance blob HTTP error",
      () => indexRegistry({ extra: { [PROVENANCE_BLOB]: { status: 500, json: {} } } }),
    ],
    [
      "a provenance blob with malformed JSON",
      () => indexRegistry({ extra: { [PROVENANCE_BLOB]: { text: "{ not json" } } }),
    ],
    [
      "a revision that is not 40 hex characters",
      () => indexRegistry({ provenance: { json: provenanceStatement("abc123") } }),
    ],
    [
      "a 40-character revision that is not hex",
      () => indexRegistry({ provenance: { json: provenanceStatement("z".repeat(40)) } }),
    ],
    [
      // `$` alone would match before the final newline; the length check rejects it.
      "a 40-hex revision followed by a newline",
      () => indexRegistry({ provenance: { json: provenanceStatement(`${PROVENANCE_SHA}\n`) } }),
    ],
    [
      "a missing revision",
      () => indexRegistry({ provenance: { json: provenanceStatement(undefined) } }),
    ],
  ] as const)("falls back to the linux image labels with %s", async (_name, make) => {
    const ghcr = make();
    await expect(resolveChannelCommit(IMAGE_BASE, CHANNEL_TAG, ghcr.fetch)).resolves.toBe(LINUX_SHA);
    // The `unknown/unknown` entry ahead of Linux is never read.
    expect(ghcr.calls.map((c) => c.path)).not.toContain(
      "/v2/builddownai/ai-implement-runner/manifests/sha256:unknowndigest",
    );
  });

  it("returns null when the fallback linux image has no commit labels", async () => {
    const ghcr = indexRegistry({ entries: [UNKNOWN_ENTRY, LINUX_ENTRY], linuxLabels: {} });
    await expect(resolveChannelCommit(IMAGE_BASE, CHANNEL_TAG, ghcr.fetch)).resolves.toBeNull();
  });

  it("returns null when the index manifest itself fails", async () => {
    const ghcr = indexRegistry({ extra: { [MANIFEST]: { status: 500, json: {} } } });
    await expect(resolveChannelCommit(IMAGE_BASE, CHANNEL_TAG, ghcr.fetch)).resolves.toBeNull();
  });

  it("returns null when the index JSON is malformed", async () => {
    const ghcr = indexRegistry({ extra: { [MANIFEST]: { text: "{ not json" } } });
    await expect(resolveChannelCommit(IMAGE_BASE, CHANNEL_TAG, ghcr.fetch)).resolves.toBeNull();
  });

  it("returns null when the linux manifest read fails", async () => {
    const ghcr = indexRegistry({
      entries: [UNKNOWN_ENTRY, LINUX_ENTRY],
      extra: { [LINUX_MANIFEST]: { status: 500, json: {} } },
    });
    await expect(resolveChannelCommit(IMAGE_BASE, CHANNEL_TAG, ghcr.fetch)).resolves.toBeNull();
  });

  it("returns null when the fallback config blob JSON is malformed", async () => {
    const ghcr = indexRegistry({
      entries: [UNKNOWN_ENTRY, LINUX_ENTRY],
      extra: { [LINUX_CONFIG_BLOB]: { text: "{ not json" } },
    });
    await expect(resolveChannelCommit(IMAGE_BASE, CHANNEL_TAG, ghcr.fetch)).resolves.toBeNull();
  });

  it("gets one token and reuses it for the attestation and provenance reads", async () => {
    const ghcr = challengingIndexRegistry();
    await expect(resolveChannelCommit(IMAGE_BASE, CHANNEL_TAG, ghcr.fetch)).resolves.toBe(PROVENANCE_SHA);

    expect(ghcr.calls.filter((c) => c.path === "/token")).toHaveLength(1);
    const authed = ghcr.calls.filter((c) => c.headers.has("authorization"));
    expect(authed.map((c) => c.path)).toEqual([
      "/v2/builddownai/ai-implement-runner/manifests/next",
      ATTESTATION_MANIFEST.slice("GET ".length),
      PROVENANCE_BLOB.slice("GET ".length),
    ]);
    for (const call of authed) expect(call.headers.get("authorization")).toBe("Bearer test-token");
  });

  it("passes one abort signal to every index read", async () => {
    const ghcr = challengingIndexRegistry();
    await resolveChannelCommit(IMAGE_BASE, CHANNEL_TAG, ghcr.fetch);
    const signals = ghcr.calls.map((c) => c.signal);
    expect(signals.every((s) => s instanceof AbortSignal)).toBe(true);
    expect(new Set(signals).size).toBe(1);
  });

  it("schedules one timeout budget for the whole index read", async () => {
    const schedule = vi.spyOn(globalThis, "setTimeout");
    try {
      const ghcr = indexRegistry();
      await expect(resolveChannelCommit(IMAGE_BASE, CHANNEL_TAG, ghcr.fetch, 7_777)).resolves.toBe(PROVENANCE_SHA);
      expect(schedule.mock.calls.filter(([, ms]) => ms === 7_777)).toHaveLength(1);
    } finally {
      schedule.mockRestore();
    }
  });

  it("returns null when the provenance read hangs past the timeout", async () => {
    vi.useFakeTimers();
    try {
      const ghcr = indexRegistry({ extra: { [PROVENANCE_BLOB]: hangUntilAborted } });
      const resultPromise = resolveChannelCommit(IMAGE_BASE, CHANNEL_TAG, ghcr.fetch, 5_000);
      await vi.advanceTimersByTimeAsync(5_001);
      await expect(resultPromise).resolves.toBeNull();
      // The exhausted budget aborts the label fallback too.
      expect(ghcr.calls.map((c) => c.path)).not.toContain(
        "/v2/builddownai/ai-implement-runner/manifests/sha256:linuxdigest",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns null when the fallback linux read hangs past the timeout", async () => {
    vi.useFakeTimers();
    try {
      const ghcr = indexRegistry({
        entries: [UNKNOWN_ENTRY, LINUX_ENTRY],
        extra: { [LINUX_MANIFEST]: hangUntilAborted },
      });
      const resultPromise = resolveChannelCommit(IMAGE_BASE, CHANNEL_TAG, ghcr.fetch, 5_000);
      await vi.advanceTimersByTimeAsync(5_001);
      await expect(resultPromise).resolves.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("isRunnerImageAllowed", () => {
  it("trusts the built-in prefixes and the lowercased owner", () => {
    expect(isRunnerImageAllowed("ghcr.io/builddownai/r:1", "acme", [])).toBe(true);
    expect(isRunnerImageAllowed("ghcr.io/acme/r:1", "Acme", [])).toBe(true);
  });

  it("refuses a namespace that only shares the owner as a string prefix", () => {
    expect(isRunnerImageAllowed("ghcr.io/acme-evil/x:1", "acme", [])).toBe(false);
  });

  it("matches extra prefixes literally", () => {
    expect(isRunnerImageAllowed("ghcr.io/axb/r:1", "acme", ["ghcr.io/a.b/"])).toBe(false);
    expect(isRunnerImageAllowed("ghcr.io/a.b/r:1", "acme", ["ghcr.io/a.b/"])).toBe(true);
    expect(isRunnerImageAllowed("ghcr.io/anything/r:1", "acme", ["ghcr.io/*/"])).toBe(false);
    expect(isRunnerImageAllowed("ghcr.io/*/r:1", "acme", ["ghcr.io/*/"])).toBe(true);
  });
});

describe("resolveSessionImage allowlist", () => {
  const EVIL = "evil.example/runner:1";
  let extra: string[];
  const resolve = (github: FakeFetch, defaultImage = DEFAULT_IMAGE) =>
    resolveSessionImage({ owner: "acme", repo: "widgets", token: "t", defaultImage, fetchImpl: github.fetch });
  const override = (image: string) => imageYml(githubFile(`image: ${image}\n`));
  const noOverride = () => imageYml(githubError(404, "Not Found"));

  beforeEach(() => {
    __clearRepoImageCacheForTests();
    extra = [];
    vi.spyOn(settings, "getRunnerImageAllowedPrefixes").mockImplementation(() => extra);
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("returns an allowed override", async () => {
    const result = await resolve(override("ghcr.io/acme/r:1"));
    expect(result).toEqual({ image: "ghcr.io/acme/r:1", source: "override" });
  });

  it("returns an allowed default", async () => {
    expect(await resolve(noOverride())).toEqual({ image: DEFAULT_IMAGE, source: "default" });
  });

  it("returns an override under an extra prefix from Settings", async () => {
    extra = ["evil.example/"];
    expect((await resolve(override(EVIL))).image).toBe(EVIL);
  });

  it("returns a default under an extra prefix from Settings", async () => {
    extra = ["registry.example/"];
    const result = await resolve(noOverride(), "registry.example/r:1");
    expect(result).toEqual({ image: "registry.example/r:1", source: "default" });
  });

  it("refuses a disallowed override without falling back to the allowed default", async () => {
    const warn = vi.mocked(console.warn);
    await expect(resolve(override(EVIL))).rejects.toBeInstanceOf(RunnerImageNotAllowedError);
    expect(warn.mock.calls.some((c) => String(c[0]).includes(`[repo-image] runner image ${EVIL} for acme/widgets is not allowed; allowed prefixes: `)
      && String(c[0]).endsWith("add a prefix at /admin#settings"))).toBe(true);
  });

  it("refuses a disallowed default", async () => {
    await expect(resolve(noOverride(), EVIL)).rejects.toBeInstanceOf(RunnerImageNotAllowedError);
  });

  it("checks the default after an invalid image.yml value falls back", async () => {
    await expect(resolve(override("not a ref"), EVIL)).rejects.toBeInstanceOf(RunnerImageNotAllowedError);
    __clearRepoImageCacheForTests();
    expect((await resolve(override("bare"))).source).toBe("default");
  });

  it("refuses a cached allowed image once the Settings row that allowed it is removed", async () => {
    extra = ["evil.example/"];
    const github = override(EVIL);
    await resolve(github);
    extra = [];
    await expect(resolve(github)).rejects.toBeInstanceOf(RunnerImageNotAllowedError);
    expect(github.calls).toHaveLength(1);
  });

  describe("stamped Fly runner image", () => {
    const STAMP = "registry.fly.io/ai-implement-sessions:deployment-abc";

    beforeEach(() => vi.stubEnv("AI_IMPLEMENT_FLY_RUNNER_IMAGE", STAMP));
    afterEach(() => vi.unstubAllEnvs());

    it("accepts the stamped image as the default", async () => {
      expect(await resolve(noOverride(), STAMP)).toEqual({ image: STAMP, source: "default" });
    });

    it("refuses an image.yml override naming the stamped image", async () => {
      await expect(resolve(override(STAMP))).rejects.toBeInstanceOf(RunnerImageNotAllowedError);
    });

    it("does not trust the Fly registry or a name merely sharing the stamp's prefix", async () => {
      for (const image of [
        "registry.fly.io/ai-implement-sessions:deployment-other",
        "registry.fly.io/ai-implement-sessions-evil:tag",
        "registry.fly.io/anything:tag",
      ]) {
        await expect(resolve(override(image))).rejects.toBeInstanceOf(RunnerImageNotAllowedError);
        await expect(resolve(noOverride(), image)).rejects.toBeInstanceOf(RunnerImageNotAllowedError);
      }
    });

    it("accepts only the current stamp value", async () => {
      vi.stubEnv("AI_IMPLEMENT_FLY_RUNNER_IMAGE", "registry.fly.io/other:tag");
      await expect(resolve(noOverride(), STAMP)).rejects.toBeInstanceOf(RunnerImageNotAllowedError);
    });
  });
});
