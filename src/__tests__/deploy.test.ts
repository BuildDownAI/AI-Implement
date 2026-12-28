import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import os from "node:os";
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import type * as DeployModule from "../deploy.js";
import { fakeFetch } from "./helpers/fake-fetch.js";

let deploy: typeof DeployModule;

afterEach(() => vi.restoreAllMocks());


beforeEach(async () => {
  vi.resetModules();
  deploy = await import("../deploy.js");
});

const ARGS = {
  app: "orchestrator",
  kgToken: "kg-token",
  kgSourceRepo: "BuildDownAI/knowledge-graph-ai-implement",
  sourceCommit: "abc1234",
  sourceRepo: "Owner/Repo",
  sourceBranch: "testing",
};

describe("flyctlArch", () => {
  it("maps Node's arch names onto flyctl's release asset names", () => {
    expect(deploy.flyctlArch("x64")).toBe("x86_64");
    expect(deploy.flyctlArch("arm64")).toBe("arm64");
  });

  it("throws rather than guessing on an unknown architecture", () => {
    // Guessing would produce a 404 on the release URL at deploy time instead of here.
    expect(() => deploy.flyctlArch("mips")).toThrow(/unsupported architecture/);
  });
});

describe("deployArgs", () => {
  it("carries the three requirements a plain `fly deploy` is missing", () => {
    const args = deploy.deployArgs(ARGS);

    // Without the secret the KG clone fail-softs and /mcp ships dead.
    expect(args).toContain("--build-secret");
    expect(args).toContain("kg_token=kg-token");
    expect(args).toContain("KG_SOURCE_REPO=BuildDownAI/knowledge-graph-ai-implement");
    // A build secret is not part of the layer cache key, so a repeat deploy would
    // otherwise reuse a stale, possibly sidecar-less layer.
    expect(args).toContain("--no-cache");
    // Without the stamps the next image cannot tell what it is running.
    expect(args).toContain("SOURCE_COMMIT=abc1234");
    expect(args).toContain("SOURCE_REPO=Owner/Repo");
    expect(args).toContain("SOURCE_BRANCH=testing");
  });

  it("targets the requested app and builds remotely", () => {
    const args = deploy.deployArgs(ARGS);
    expect(args[0]).toBe("deploy");
    expect(args).toContain("--remote-only");
    expect(args[args.indexOf("--app") + 1]).toBe("orchestrator");
  });

  it.each(["app", "sourceCommit", "sourceRepo", "sourceBranch"] as const)(
    "refuses to deploy with an empty %s",
    (field) => {
      // An empty stamp leaves the next version unable to tell what it is running.
      expect(() => deploy.deployArgs({ ...ARGS, [field]: "" })).toThrow(
        new RegExp(`empty ${field}`),
      );
    },
  );

  it("omits KG build-secret and build-arg when kgToken or kgSourceRepo is absent", () => {
    // Null KG fields → sidecar-less build; no token leaks into the build context.
    const args = deploy.deployArgs({ ...ARGS, kgToken: null, kgSourceRepo: null });
    expect(args).not.toContain("--build-secret");
    expect(args.some((a) => a.startsWith("KG_SOURCE_REPO="))).toBe(false);
    expect(args).toContain("SOURCE_COMMIT=abc1234");
    expect(args[0]).toBe("deploy");
  });

  it("rejects asymmetric KG fields (token without repo)", () => {
    expect(() => deploy.deployArgs({ ...ARGS, kgSourceRepo: null })).toThrow(/kgToken and kgSourceRepo must both be set or both be absent/);
  });

  it("rejects asymmetric KG fields (repo without token)", () => {
    expect(() => deploy.deployArgs({ ...ARGS, kgToken: null })).toThrow(/kgToken and kgSourceRepo must both be set or both be absent/);
  });

  it("accepts a configured project-specific KG repo", () => {
    const args = deploy.deployArgs({ ...ARGS, kgSourceRepo: "Answer9-llc/knowledge-graph-answer9-app" });
    expect(args).toContain("KG_SOURCE_REPO=Answer9-llc/knowledge-graph-answer9-app");
  });

  it.each([
    "https://github.com/Answer9-llc/knowledge-graph-answer9-app",
    "Answer9-llc/knowledge-graph-answer9-app.git;echo nope",
    "Answer9-llc",
    "Answer9-llc/knowledge-graph-answer9-app/extra",
    "../knowledge-graph-answer9-app",
  ])("rejects malformed KG source repo %s", (kgSourceRepo) => {
    expect(() => deploy.deployArgs({ ...ARGS, kgSourceRepo })).toThrow(/KG_SOURCE_REPO/);
  });
});

describe("imageBuildArgs", () => {
  const BUILD = { app: "orchestrator", tag: "testing-abc1234", sourceCommit: "abc1234", sourceRepo: "Owner/Repo", sourceBranch: "testing", baseRegistry: "mirror.gcr.io" };
  const base = (app: string) => deploy.deployArgs({ app, kgToken: null, kgSourceRepo: null, sourceCommit: "abc1234", sourceRepo: "Owner/Repo", sourceBranch: "testing" });

  it("builds the orchestrator image with the runner image and no KG field", () => {
    const args = deploy.imageBuildArgs({ ...BUILD, dockerfile: "Dockerfile", runnerImage: "registry.fly.io/sessions:runner-testing-abc1234" });
    expect(args).toEqual([...base("orchestrator"), "--build-only", "--push", "--dockerfile", "Dockerfile", "--image-label", "testing-abc1234",
      "--build-arg", "BASE_REGISTRY=mirror.gcr.io", "--build-arg", "RUNNER_IMAGE=registry.fly.io/sessions:runner-testing-abc1234"]);
    expect(args.join(" ")).not.toMatch(/kg_token|KG_SOURCE_REPO|--build-secret/);
  });

  it("passes an empty RUNNER_IMAGE when there is no runner image", () => {
    expect(deploy.imageBuildArgs({ ...BUILD, dockerfile: "Dockerfile" }).slice(-2)).toEqual(["--build-arg", "RUNNER_IMAGE="]);
  });

  it("builds the runner image for the sessions app without RUNNER_IMAGE", () => {
    const args = deploy.imageBuildArgs({ ...BUILD, app: "sessions", dockerfile: "Dockerfile.session", tag: "runner-testing-abc1234", baseRegistry: "docker.io" });
    expect(args).toEqual([...base("sessions"), "--build-only", "--push", "--dockerfile", "Dockerfile.session", "--image-label", "runner-testing-abc1234", "--build-arg", "BASE_REGISTRY=docker.io"]);
    expect(args.join(" ")).not.toContain("RUNNER_IMAGE");
  });
});

describe("deployScratch", () => {
  it("gives each call its own owner-only directory", async () => {
    const [a, b] = await Promise.all([deploy.deployScratch(), deploy.deployScratch()]);
    try {
      expect(a).not.toBe(b);
      expect(statSync(a).mode & 0o777).toBe(0o700);
      expect(existsSync(b)).toBe(true);
    } finally { await Promise.all([rm(a, { recursive: true, force: true }), rm(b, { recursive: true, force: true })]); }
  });

  it("is removed by runSelfDeployFlyctl when the run fails, leaving other directories alone", async () => {
    vi.doMock("../github-app-auth.js", async (orig) => ({ ...await orig<object>(), mintSourceTokenOrJwt: vi.fn(async () => ({ token: "t", authMode: "app" })) }));
    vi.doMock("../github.js", async (orig) => ({ ...await orig<object>(), fetchRepoTarball: vi.fn(async () => Buffer.alloc(0)) }));
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 500 })));
    vi.resetModules();
    const mod = await import("../deploy.js");
    const other = await mod.deployScratch();
    const before = new Set(readdirSync(os.tmpdir()).filter(n => n.startsWith("ai-implement-deploy-")));
    try {
      await expect(mod.runSelfDeployFlyctl({ owner: "o", repo: "r", commit: "abc1234", githubAppId: "1", githubAppPrivateKey: "k", args: [], flyDeployToken: "tok", signal: new AbortController().signal })).rejects.toThrow("download failed");
      expect(new Set(readdirSync(os.tmpdir()).filter(n => n.startsWith("ai-implement-deploy-")))).toEqual(before);
      expect(existsSync(other)).toBe(true);
    } finally { await rm(other, { recursive: true, force: true }); vi.doUnmock("../github-app-auth.js"); vi.doUnmock("../github.js"); vi.unstubAllGlobals(); }
  });
});

describe("runFlyctl failure tail", () => {
  it("redacts every secret from the logged tail of a failing subprocess", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const scratch = await deploy.deployScratch();
    try {
      const script = 'echo "auth FlyV1 sessions-secret-1"; echo "retry FlyV1 deploy-secret-2" >&2; exit 3';
      await expect(deploy.runFlyctl("sh", ["-c", script], { cwd: scratch, env: { PATH: process.env.PATH ?? "" }, timeoutMs: 30_000, secrets: ["FlyV1 sessions-secret-1", "FlyV1 deploy-secret-2"] })).rejects.toThrow("flyctl exited 3");
      const logged = err.mock.calls.map(c => c.join(" ")).join("\n");
      expect(logged).toContain("[redacted]");
      expect(logged).not.toContain("sessions-secret-1");
      expect(logged).not.toContain("deploy-secret-2");
    } finally { await rm(scratch, { recursive: true, force: true }); }
  });

  it("runSelfDeployFlyctl passes the deploy token as a secret to runFlyctl", () => {
    const src = readFileSync(new URL("../deploy.ts", import.meta.url), "utf8");
    expect(src).toMatch(/secrets: \[input\.flyDeployToken\]/);
  });
});

describe("readKgSourceRepo", () => {
  it("returns null when the setting is absent", () => {
    expect(deploy.readKgSourceRepo(undefined)).toBeNull();
    expect(deploy.readKgSourceRepo(null)).toBeNull();
  });

  it("returns null without warning for an absent or empty value", () => {
    const warn = vi.fn();
    expect(deploy.readKgSourceRepo(undefined, warn)).toBeNull();
    expect(deploy.readKgSourceRepo(null, warn)).toBeNull();
    expect(deploy.readKgSourceRepo("", warn)).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it("accepts a valid project-specific repository", () => {
    expect(deploy.readKgSourceRepo("Answer9-llc/knowledge-graph-answer9-app")).toBe(
      "Answer9-llc/knowledge-graph-answer9-app",
    );
  });

  it("warns and disables self-deploy for a malformed explicit value", () => {
    const warn = vi.fn();
    expect(deploy.readKgSourceRepo("https://github.com/Answer9-llc/kg", warn)).toBeNull();
    expect(warn).toHaveBeenCalledWith("[deploy] invalid KG_SOURCE_REPO; self-deploy disabled");
  });
});

describe("Dockerfile KG source repo wiring", () => {
  it("persists the KG_SOURCE_REPO build arg into the runtime image for later self-deploys", () => {
    const dockerfile = readFileSync(new URL("../../Dockerfile", import.meta.url), "utf8");

    expect(dockerfile).toMatch(/^ARG KG_SOURCE_REPO\s*$/m);
    expect(dockerfile).not.toContain("ARG KG_SOURCE_REPO=");
    expect(dockerfile).toContain("ENV KG_SOURCE_REPO=$KG_SOURCE_REPO");
    expect(dockerfile).toContain('[ "$kg_owner" = "$KG_SOURCE_REPO" ]');
    expect(dockerfile).toContain('FROM kg-artifact-${KG_ARTIFACT_KIND:-base} AS kg-artifact');
    expect(dockerfile).toContain('ARG KG_ARTIFACT_KIND=${KG_SOURCE_REPO:+customer}');
    expect(dockerfile).toContain('touch /app/kg/.base-only');
  });
});

describe("resolveFlyctl", () => {
  it("rejects a download whose digest does not match the pin", async () => {
    // The digest check runs before anything is written, so a tampered or truncated
    // download never reaches the disk or the deploy.
    const fetchImpl = vi.fn().mockResolvedValue(new Response(new Uint8Array([1, 2, 3])));

    await expect(deploy.resolveFlyctl(os.tmpdir(), fetchImpl as unknown as typeof fetch)).rejects.toThrow(
      /digest mismatch/,
    );
  });

  it("surfaces a failed download rather than proceeding", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response("nope", { status: 404 }));

    await expect(deploy.resolveFlyctl(os.tmpdir(), fetchImpl as unknown as typeof fetch)).rejects.toThrow(
      /HTTP 404/,
    );
  });
});

describe("canSelfDeploy", () => {
  const configured = {
    flyDeployToken: "fly-token",
    flyOrchestratorApp: "orchestrator",
    selfDeployTarget: { owner: "Owner", repo: "Repo", branch: "testing", runningCommit: "abc" },
  };

  it("is true when a token, an app and build stamps are all present", () => {
    expect(deploy.canSelfDeploy(configured)).toBe(true);
  });

  it.each(["flyDeployToken", "flyOrchestratorApp", "selfDeployTarget"] as const)(
    "is false without %s",
    (field) => {
      // The predicate is the single definition of "can this orchestrator deploy itself",
      // asserted directly here. A type
      // predicate's body is not verified by the compiler, so this table is what holds it honest.
      expect(deploy.canSelfDeploy({ ...configured, [field]: null })).toBe(false);
    },
  );
});

describe("self-deploy drain exclusion", () => {
  it("excludes only the supplied invocation and preserves the default query", async () => {
    const { queryNonCompletedInvocations } = await import("../restate/admin-api.js");
    const fake = fakeFetch({ "POST /query": { json: { rows: [{ count: 0 }] } } });
    await queryNonCompletedInvocations(fake.fetch, "http://admin", "http://endpoint", { excludeInvocationId: "inv'123" });
    const excluded = JSON.parse(fake.calls[0].body).query as string;
    expect(excluded).toContain("id != 'inv''123'");
    expect(excluded).toContain("status != 'completed' AND status != 'scheduled'");
    expect(excluded).not.toContain("target_service_name !=");
    await queryNonCompletedInvocations(fake.fetch, "http://admin", "http://endpoint");
    expect(JSON.parse(fake.calls[1].body).query).not.toContain("id !=");
  });

  it("passes the exclusion through the drain factory", async () => {
    const fake = fakeFetch({ "POST /query": { json: { rows: [{ count: 0 }] } } }).install();
    expect(await deploy.createRestateDrainProbes("inv-123").oldDeploymentInvocations()).toBe(0);
    expect(JSON.parse(fake.calls[0].body).query).toContain("id != 'inv-123'");
  });

  it.each([null, "pending", "failure", "success"])("checks the exact GitHub publication context (%s)", async state => {
    const auth = await import("../github-app-auth.js");
    const mint = vi.spyOn(auth, "mintSourceTokenOrJwt").mockResolvedValue({ token: "installation-token", authMode: "installation" });
    const mod = await import("../restate/self-deploy.js");
    const { githubImagePublished } = await import("../deploy-availability.js");
    const statuses = [{ context: "unrelated", state: "success" }, ...(state ? [{ context: "orchestrator-image/published", state }] : [])];
    const fake = fakeFetch({ "GET /repos/watched/source/commits/full-commit/statuses": { json: statuses } }).install();
    expect(await githubImagePublished("app", "key", { owner: "watched", repo: "source" }, "full-commit", "orchestrator-image/published")).toBe(state === "success");
    expect(mint).toHaveBeenCalledWith("app", "key", "watched", { permissions: { statuses: "read" }, repositories: ["source"] });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].headers.get("authorization")).toBe("Bearer installation-token");
    expect("publishedImageManifestHead" in mod).toBe(false);
    expect(readFileSync(new URL("../restate/self-deploy.ts", import.meta.url), "utf8")).not.toContain("registryHead");
  });

  it("reads only the context it is asked for, so one registry copy's status never stands for the other's", async () => {
    const auth = await import("../github-app-auth.js");
    vi.spyOn(auth, "mintSourceTokenOrJwt").mockResolvedValue({ token: "installation-token", authMode: "installation" });
    const { githubImagePublished } = await import("../deploy-availability.js");
    fakeFetch({ "GET /repos/watched/source/commits/full-commit/statuses": { json: [{ context: "orchestrator-image/published", state: "success" }] } }).install();
    const read = (context: string) => githubImagePublished("app", "key", { owner: "watched", repo: "source" }, "full-commit", context);

    expect(await read("orchestrator-image/public")).toBe(false);
    expect(await read("orchestrator-image/published")).toBe(true);
  });

  it("paginates and uses the latest publication status", async () => {
    const auth = await import("../github-app-auth.js");
    vi.spyOn(auth, "mintSourceTokenOrJwt").mockResolvedValue({ token: "installation-token", authMode: "installation" });
    const { githubImagePublished } = await import("../deploy-availability.js");
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json(Array.from({ length: 100 }, () => ({ context: "ci", state: "success" }))))
      .mockResolvedValueOnce(Response.json([{ context: "orchestrator-image/published", state: "pending" }, { context: "orchestrator-image/published", state: "success" }]));
    expect(await githubImagePublished("app", "key", { owner: "watched", repo: "source" }, "full-commit", "orchestrator-image/published")).toBe(false);
    expect(fetchSpy.mock.calls[1][0]).toContain("page=2");
  });

  it("reads public statuses and propagates permission failures", async () => {
    const auth = await import("../github-app-auth.js");
    const mint = vi.spyOn(auth, "mintSourceTokenOrJwt").mockResolvedValue({ token: null, authMode: "public" });
    const { githubImagePublished } = await import("../deploy-availability.js");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json([{ context: "orchestrator-image/published", state: "success" }]));
    const check = () => githubImagePublished("app", "key", { owner: "watched", repo: "source" }, "full-commit", "orchestrator-image/published");
    expect(await check()).toBe(true);
    expect(fetchSpy).toHaveBeenCalledOnce();
    mint.mockRejectedValueOnce(Object.assign(new Error("forbidden"), { status: 403 }));
    await expect(check()).rejects.toMatchObject({ status: 403 });
    mint.mockResolvedValue({ token: "installation-token", authMode: "installation" });
    fetchSpy.mockResolvedValue(new Response("", { status: 401 }));
    await expect(check()).rejects.toMatchObject({ status: 401 });
  });
});

describe("the in-memory deploy is gone", () => {
  it("exports no runDeploy, makeStartDeploy or in-process drain wait", () => {
    for (const name of ["runDeploy", "makeStartDeploy", "waitForQuiet", "drainPollMs"]) {
      expect(name in deploy).toBe(false);
    }
  });
});
