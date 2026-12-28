import { createSelfDeployOutcomeHandler, createRestateRegistrationGate, onRestateRegistered, releaseUnownedDeployHoldAtBoot } from "../../index.js";
import { clearDeployHold, getDeployStartedAt, isDeployHeld, setDeployHold } from "../../deploy-hold.js";
import { initSettingsTable } from "../../runner-mode.js";
import { callToolAsSystem } from "../../restate/tools-client.js";
import { decideAvailabilityAction } from "../../deploy-policy.js";
import * as restate from "@restatedev/restate-sdk";
import { queryNonCompletedInvocations } from "../../restate/admin-api.js";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { selfDeployRecovery, createSelfDeploy, createSelfDeployIngressClient, type SelfDeployConfig, type SelfDeployRecord, type SelfDeployStartResult, type SelfDeployStatus, type SelfDeploySetOptionsResult, type SelfDeployOptions } from "../../restate/self-deploy.js";
import { callObject, callService, killInvocation, gate, eventually, journalEntries, journalText, queryInvocations, replaceEndpoint, setObjectState, startRetryEnabled, startVariants, stopAll, VARIANTS, type RestateEnvironment } from "./harness.js";
import * as githubAuth from "../../github-app-auth.js";
import { anonymousImageReadable, githubImagePublished } from "../../deploy-availability.js";
import { fakeFetch, type Routes } from "../helpers/fake-fetch.js";
import { makeAppPrivateKey } from "../helpers/builders.js";
import * as notify from "../../notify.js";
import { COMMIT, deployFixture } from "./self-deploy-fixture.js";

describe("SelfDeploy durable phase machine", () => {
  let f = deployFixture();
  // Each scenario resets its fakes; the object factory still reads the current injected dependencies.
  const object = () => createSelfDeploy(new Proxy({} as typeof f.deps, { get: (_t, key) => f.deps[key as keyof typeof f.deps] }));
  let envs: Map<string, RestateEnvironment>;
  beforeAll(async () => { envs = await startVariants([object(), selfDeployRecovery]); }, 60_000);
  afterAll(async () => stopAll(envs));
  const call = <T>(env: RestateEnvironment, handler: string, body: unknown = {}) => callObject<T>(env.baseUrl(), "SelfDeploy", "test-app", handler, body);
  const start = (env: RestateEnvironment) => call<SelfDeployStartResult>(env, "start", { branch: "testing", requestedBy: "owner" });
  const read = async (env: RestateEnvironment) => (await call<SelfDeployStatus>(env, "status")).deploy;
  const setOptions = (env: RestateEnvironment, applyFlyToml: boolean) => call<SelfDeploySetOptionsResult>(env, "setOptions", { applyFlyToml });
  const patchOptions = (env: RestateEnvironment, patch: Partial<SelfDeployOptions>) => call<SelfDeploySetOptionsResult>(env, "setOptions", patch);
  const terminal = async (env: RestateEnvironment, fixture: ReturnType<typeof deployFixture>, expected: string, reason: SelfDeployRecord["reason"] = null) => {
    const record = await phase(env, expected);
    await eventually(async () => fixture.state.outcomes, outcomes => outcomes.some(r => r.deployId === record!.deployId), { label: "terminal callback" });
    expect(record).toMatchObject({ phase: expected, reason, finishedAt: expect.any(Number) });
    expect(record!.finishedAt!).toBeGreaterThanOrEqual(record!.startedAt);
    expect(fixture.state.outcomes.filter(r => r.deployId === record!.deployId)).toEqual([record]);
    expect(fixture.deps.onOutcome).toHaveBeenCalledWith(record, reason === "apply-failed" ? expect.any(String) : undefined);
    return record;
  };
  const phase = (env: RestateEnvironment, value: string) => eventually(() => read(env), r => r?.phase === value, { label: value });
  // A Fly Machines 400 for a just-pushed tag whose manifest is not visible to Fly yet.
  const imageNotVisible = () => Object.assign(new Error(
    "Failed to update machine m1 (400): failed to get manifest registry.fly.io/test-app:testing-abcdef0: request failed: not found [http 404]",
  ), { status: 400 });
  it.each(VARIANTS)("serializes hold recovery with start in both lock orders (%s)", async label => {
    const env = envs.get(label)!;
    for (const first of ["start", "releaseUnownedHold"] as const) {
      f = deployFixture();
      const key = `race-${first}`;
      const entered = gate("first exclusive effect");
      const original = first === "start" ? f.deps.head : f.deps.setHold;
      if (first === "start") f.deps.head = vi.fn(async (target, branch) => { await entered.wait(); return (original as typeof f.deps.head)(target, branch); });
      else f.deps.setHold = vi.fn(async held => { await entered.wait(); await (original as typeof f.deps.setHold)(held); });
      const invoke = (handler: string) => handler === "releaseUnownedHold" ? createSelfDeployIngressClient(() => key, env.baseUrl()).releaseUnownedHold() : callObject(env.baseUrl(), "SelfDeploy", key, handler,
        handler === "start" ? { branch: "testing", requestedBy: "owner" } : {});
      const pending = invoke(first);
      await entered.reached();
      const second = invoke(first === "start" ? "releaseUnownedHold" : "start");
      try {
        await eventually(() => queryInvocations(env.adminAPIBaseUrl(), `target_service_name = 'SelfDeploy' AND target_service_key = '${key}' AND target_handler_name = '${first === "start" ? "releaseUnownedHold" : "start"}' AND status = 'pending'`),
          rows => rows.length > 0, { label: "second exclusive handler queued" });
      } finally { entered.release(); }
      await Promise.all([pending, second]);
      expect(f.state.held).toBe(true);
      expect((await callObject<SelfDeployStatus>(env.baseUrl(), "SelfDeploy", key, "status", {})).deploy?.phase).toBe("draining");
      await callObject(env.baseUrl(), "SelfDeploy", key, "cancel", { requestedBy: "owner" });
    }
  });
  it.each(VARIANTS)("recovers only unowned holds after successful boot registration (%s)", async label => {
    initSettingsTable();
    const env = envs.get(label)!;
    f = deployFixture();
    f.deps.setHold = vi.fn(async held => { if (held) setDeployHold(); else clearDeployHold(); });
    const boot = (releaseHold: () => Promise<void>, step = vi.fn(async () => {})) => onRestateRegistered({
      releaseHold, sweep: step, scrub: step, seed: step, refresh: step,
    });
    const log = vi.spyOn(console, "log");
    const error = vi.spyOn(console, "error");
    try {
      for (const current of [null, "draining", "applying", "verifying", "succeeded", "failed", "cancelled"] as const) {
        const key = `boot-${current}`;
        if (current) await setObjectState(env.adminAPIBaseUrl(), "SelfDeploy", key, "deploy", {
          deployId: "boot", phase: current, target: { repo: "owner/repo", branch: "testing", commit: COMMIT, image: "image", source: "published" },
          requestedBy: "owner", startedAt: 1, finishedAt: null, reason: null,
        } satisfies SelfDeployRecord);
        setDeployHold();
        const releaseUnownedHold = vi.fn(() => createSelfDeployIngressClient(() => key, env.baseUrl()).releaseUnownedHold());
        const registered = gate("registration");
        const registration = createRestateRegistrationGate(() => false, {
          startRestateEndpoint: async () => {},
          registerRestateEndpoint: async () => { await registered.wait(); return { outcome: "registered-no-force" }; },
          onRegistered: () => boot(() => releaseUnownedDeployHoldAtBoot({ releaseUnownedHold })),
        });
        const pending = registration.attempt();
        await registered.reached();
        expect(isDeployHeld()).toBe(true);
        expect(releaseUnownedHold).not.toHaveBeenCalled();
        expect(await callToolAsSystem("list_projects", {})).toEqual({ status: "unavailable" });
        registered.release();
        await pending;
        const active = current !== null && ["draining", "applying", "verifying"].includes(current);
        expect(isDeployHeld()).toBe(active);
        if (!active) {
          expect(getDeployStartedAt()).toBeNull();
          const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ content: [] })));
          await callToolAsSystem("list_projects", {}, { restateReady: () => true, fetchImpl });
          expect(fetchImpl).toHaveBeenCalledOnce();
        }
        clearDeployHold();
      }
      expect(log.mock.calls.filter(c => c[0] === "[self-deploy] released an unowned deploy hold at boot")).toHaveLength(4);
      const releaseUnownedHold = vi.fn(async (): Promise<{ released: boolean }> => { throw new Error("release unavailable"); });
      await boot(() => releaseUnownedDeployHoldAtBoot({ releaseUnownedHold }));
      expect(releaseUnownedHold).not.toHaveBeenCalled();
      setDeployHold();
      await boot(() => releaseUnownedDeployHoldAtBoot({ releaseUnownedHold }));
      expect(isDeployHeld()).toBe(true);
      expect(error.mock.calls.flat().join(" ")).toContain("release unavailable");
      for (const outcome of ["unreachable", "declined-conflict"] as const) {
        const otherBootSteps = vi.fn(async () => {});
        const onRegistered = vi.fn(() => boot(() => releaseUnownedDeployHoldAtBoot({ releaseUnownedHold }), otherBootSteps));
        const registration = createRestateRegistrationGate(() => false, {
          startRestateEndpoint: async () => {}, registerRestateEndpoint: async () => ({ outcome }), onRegistered,
        });
        try {
          releaseUnownedHold.mockClear();
          await registration.attempt();
          expect(onRegistered).not.toHaveBeenCalled();
          expect(otherBootSteps).not.toHaveBeenCalled();
          expect(releaseUnownedHold).not.toHaveBeenCalled();
        }
        finally { registration.stopRetrying(); }
        expect(isDeployHeld()).toBe(true);
      }
    } finally { clearDeployHold(); log.mockRestore(); error.mockRestore(); }
  });
  it.each(VARIANTS)("holds, deduplicates, drains without sleeping, preserves full config and succeeds (%s)", async label => {
    f = deployFixture();
    const env = envs.get(label)!;
    const before = structuredClone(f.machine.config);
    const first = await start(env);
    expect(first).toMatchObject({ alreadyActive: false, commit: COMMIT });
    expect(f.state.held).toBe(true);
    expect((await read(env))?.target.repo).toBe("owner/repo");
    expect(f.deps.head).toHaveBeenCalledWith(expect.objectContaining({ owner: "owner", repo: "repo" }), "testing");
    expect(await start(env)).toEqual({ ...first, alreadyActive: true });
    await eventually(() => queryInvocations(env.adminAPIBaseUrl(), "target_service_name = 'SelfDeploy' AND target_handler_name = 'checkDrain' AND status = 'scheduled'"), r => r.length > 0, { label: "scheduled drain" });
    const open = await queryInvocations(env.adminAPIBaseUrl(), "target_service_name = 'SelfDeploy' AND status != 'completed' AND status != 'scheduled'");
    expect(open.every(r => r.target_handler_name === "checkDrain")).toBe(true);
    expect(f.deps.drainProbes).toHaveBeenCalledWith(expect.any(String));
    f.state.work = false;
    await terminal(env, f, "succeeded");
    expect(f.state.reads).toBeGreaterThanOrEqual(1);
    expect(f.state.held).toBe(false);
    expect(f.state.outcomes).toHaveLength(1);
    expect(f.deps.fly.updateMachine).toHaveBeenCalledExactlyOnceWith("secret-fly", "test-app", "m1", { ...before, image: (first as { image: string }).image });
  });
  it.each(VARIANTS.flatMap(([variant]) => (["testing", "main"] as const).map(branch => [variant, branch] as const)))("resolves the watched repo, pins it through apply and honors the requested branch (%s, %s)", async (label, branch) => {
    f = deployFixture(); const env = envs.get(label)!;
    const watchedHead = "fedcba9876543210";
    const watchedPolicy = { autoDeploy: true, notifyAvailable: true, watchedRepo: "fork-owner/AI-Implement", watchedRef: "testing" };
    f.deps.getDeployPolicy = vi.fn(() => watchedPolicy);
    f.config.kgSourceRepo = "owner/kg";
    vi.mocked(f.deps.head).mockImplementation(async (target, requestedBranch) => target.owner === "fork-owner" && target.repo === "AI-Implement" && requestedBranch === branch ? watchedHead : COMMIT);
    // A KG orchestrator builds its image, so the poll finds the head deployable at once.
    const poll = { configured: true, available: true, headCommit: watchedHead, held: false, policy: watchedPolicy, lastActedCommit: null as string | null, imageReady: true };
    expect(decideAvailabilityAction(poll)).toBe("deploy");
    const result = await call<SelfDeployStartResult>(env, "start", { branch, requestedBy: "auto-deploy" });
    expect(result).toMatchObject({ commit: watchedHead, alreadyActive: false });
    expect(f.deps.head).toHaveBeenCalledWith(expect.objectContaining({ owner: "fork-owner", repo: "AI-Implement" }), branch);
    expect((await read(env))?.target).toMatchObject({ repo: "fork-owner/AI-Implement", branch, commit: watchedHead });
    if (!("commit" in result)) throw new Error("deploy did not start");
    expect(decideAvailabilityAction({ ...poll, lastActedCommit: result.commit })).toBe("none");
    expect(decideAvailabilityAction({ ...poll, lastActedCommit: result.commit, headCommit: "next-head" })).toBe("deploy");
    watchedPolicy.watchedRepo = "other/repo";
    f.state.commit = watchedHead; f.state.work = false;
    await terminal(env, f, "succeeded");
    expect(f.deps.getDeployPolicy).toHaveBeenCalledOnce();
    expect(f.deps.flyctl).toHaveBeenCalledWith(expect.objectContaining({ target: expect.objectContaining({ repo: "fork-owner/AI-Implement" }) }), expect.arrayContaining(["SOURCE_REPO=fork-owner/AI-Implement", `SOURCE_COMMIT=${watchedHead}`, `SOURCE_BRANCH=${branch}`]), "secret-fly", expect.any(AbortSignal));
  });
  it.each(VARIANTS.flatMap(([variant]) => (["testing", "main"] as const).map(branch => [variant, branch] as const)))("checks publication for the resolved watched repo and full commit (%s, %s)", async (label, branch) => {
    f = deployFixture(); const env = envs.get(label)!;
    const commit = "fedcba9876543210fedcba9876543210fedcba98";
    f.deps.getDeployPolicy = vi.fn(() => ({ watchedRepo: "fork-owner/AI-Implement", watchedRef: "testing" }));
    f.state.head = commit;
    // The status and the image name the same repository: the fork's publish job pushes to the fork owner's namespace.
    const image = `ghcr.io/fork-owner/ai-implement-orchestrator:${branch}-fedcba9`;
    try {
      expect(await call<SelfDeployStartResult>(env, "start", { branch, requestedBy: "owner" })).toMatchObject({ commit, image, alreadyActive: false });
      expect(f.deps.imagePublished).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ owner: "fork-owner", repo: "AI-Implement" }), commit, "orchestrator-image/public");
      expect((await read(env))?.target).toEqual({ repo: "fork-owner/AI-Implement", branch, commit, image, source: "published" });
    } finally {
      // A failure above must not leave a draining deploy on the shared key for the tests after it.
      await call(env, "cancel", { requestedBy: "owner" });
    }
  });
  it.each(VARIANTS)("resolves the image each kind of orchestrator applies (%s)", async label => {
    const env = envs.get(label)!;
    // Each kind deploys its own app: the object key and flyOrchestratorApp are both FLY_APP_NAME in production, and a built image is named after it.
    const kinds: { key: string; config: Partial<SelfDeployConfig>; image: string; source: "published" | "built" }[] = [
      // Any Fly organization can pull the public GHCR image, and registry repository names are lowercase.
      { key: "self-hosted", config: { selfDeployTarget: { owner: "BuildDownAI", repo: "AI-Implement" } }, image: "ghcr.io/builddownai/ai-implement-orchestrator:testing-abcdef0", source: "published" },
      { key: "self-hosted-with-kg", config: { kgSourceRepo: "owner/kg" }, image: "registry.fly.io/self-hosted-with-kg:deploy-abcdef0", source: "built" },
      { key: "control-plane", config: { imageApp: "owned-images" }, image: "registry.fly.io/owned-images:testing-abcdef0", source: "published" },
    ];
    for (const { key, config, image, source } of kinds) {
      f = deployFixture(); Object.assign(f.config, { flyOrchestratorApp: key }, config);
      try {
        expect(await callObject(env.baseUrl(), "SelfDeploy", key, "start", { branch: "testing", requestedBy: "owner" }), key).toMatchObject({ commit: COMMIT, image, alreadyActive: false });
        expect((await callObject<SelfDeployStatus>(env.baseUrl(), "SelfDeploy", key, "status", {})).deploy?.target, key).toMatchObject({ commit: COMMIT, image, source });
        // Only the public image is read anonymously: a built image needs no publication, and Fly's registry no anonymous read.
        expect(vi.mocked(f.deps.imageReadable).mock.calls, key).toEqual(key === "self-hosted" ? [[image]] : []);
      } finally {
        await callObject(env.baseUrl(), "SelfDeploy", key, "cancel", { requestedBy: "owner" });
      }
    }
  });
  it.each(VARIANTS)("refuses a published image nobody can pull before the hold, naming the image (%s)", async label => {
    f = deployFixture(); const env = envs.get(label)!;
    const previous = await read(env);
    f.state.readable = false;
    const warnings = vi.spyOn(console, "warn");
    try {
      expect(await start(env)).toEqual({ reason: "image-not-published" });
      const image = "ghcr.io/owner/ai-implement-orchestrator:testing-abcdef0";
      expect(f.deps.imageReadable).toHaveBeenCalledExactlyOnceWith(image);
      expect(warnings.mock.calls.flat().join("\n")).toContain(`[self-deploy] ${image} cannot be pulled anonymously`);
      expect(await read(env)).toEqual(previous);
      expect(f.deps.setHold).not.toHaveBeenCalled();
      for (const flyCall of Object.values(f.deps.fly)) expect(flyCall).not.toHaveBeenCalled();
    } finally {
      warnings.mockRestore();
      // A deploy this test started by mistake must not hold the shared key for the tests after it.
      await call(env, "cancel", { requestedBy: "owner" });
    }
  });
  it.each(VARIANTS)("reads the public image through the real GHCR client before the hold (%s)", async label => {
    const env = envs.get(label)!;
    const realFetch = globalThis.fetch;
    const manifest = "HEAD /v2/owner/ai-implement-orchestrator/manifests/testing-abcdef0";
    // index.ts wires imageReadable to anonymousImageReadable, which reaches GHCR through the global fetch.
    const startThroughGhcr = async (routes: Routes) => {
      f = deployFixture();
      f.deps.imageReadable = vi.fn(image => anonymousImageReadable(image));
      const ghcr = fakeFetch(routes);
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => String(input).startsWith("https://ghcr.io/") ? ghcr.fetch(input, init) : realFetch(input, init));
      try { return { result: await start(env), ghcr }; } finally { fetchSpy.mockRestore(); }
    };
    // A private or missing package: GHCR refuses the anonymous token, with the body it sends.
    const refused = await startThroughGhcr({ "GET /token": { status: 403, json: { errors: [{ code: "DENIED", message: "requested access to the resource is denied" }] } } });
    expect(refused.result).toEqual({ reason: "image-not-published" });
    expect(refused.ghcr.calls.map(c => `${c.method} ${c.path}`)).toEqual(["GET /token"]);
    expect(f.deps.setHold).not.toHaveBeenCalled();
    // A public tag: the token, then the manifest, and only then the hold.
    const readable = await startThroughGhcr({ "GET /token": { json: { token: "anonymous-token" } }, [manifest]: { status: 200 } });
    try {
      expect(readable.result).toMatchObject({ image: "ghcr.io/owner/ai-implement-orchestrator:testing-abcdef0", alreadyActive: false });
      expect(readable.ghcr.calls.map(c => `${c.method} ${c.path}`)).toEqual(["GET /token", manifest]);
      expect(f.deps.setHold).toHaveBeenCalledWith(true);
    } finally {
      await call(env, "cancel", { requestedBy: "owner" });
    }
  });
  it("reads successful public image publication without an Authorization header", async () => {
    const mint = vi.spyOn(githubAuth, "mintSourceTokenOrJwt").mockResolvedValue({ token: null, authMode: "public" });
    const github = fakeFetch({ "GET /repos/owner/repo/commits/abcdef0123456789/statuses": { json: [{ context: "orchestrator-image/published", state: "success" }] } }).install();
    try {
      expect(await githubImagePublished("app", "key", { owner: "owner", repo: "repo" }, "abcdef0123456789", "orchestrator-image/published")).toBe(true);
      expect(github.calls).toHaveLength(1);
      expect(github.calls[0].headers.has("authorization")).toBe(false);
    } finally { mint.mockRestore(); }
  });
  it.each(VARIANTS)("reads a watched owner the App is not installed on through the real mint, with a token from an account it is installed on (%s)", async label => {
    const env = envs.get(label)!;
    f = deployFixture();
    githubAuth.clearTokenCache();
    // A client's own App: installed on the client's organization, never on the watched owner. The key signs, as the mint needs.
    const appKey = makeAppPrivateKey();
    f.deps.imagePublished = vi.fn((target, commit, context) => githubImagePublished("app", appKey, target, commit, context));
    const github = fakeFetch({
      "GET /orgs/owner/installation": { status: 404, json: { message: "Not Found" } },
      "GET /users/owner/installation": { status: 404, json: { message: "Not Found" } },
      "GET /app/installations": { json: [{ id: 9, account: { login: "client-org", type: "Organization" }, repository_selection: "selected", permissions: { contents: "write", metadata: "read" }, target_type: "Organization" }] },
      "GET /orgs/client-org/installation": { json: { id: 9, repository_selection: "selected", permissions: { contents: "write", metadata: "read" } } },
      "POST /app/installations/9/access_tokens": { status: 201, json: { token: "client-installation-token", expires_at: "2099-01-01T00:00:00Z" } },
      "GET /repos/owner/repo/commits/abcdef0123456789/statuses": { json: [{ context: "orchestrator-image/public", state: "success" }] },
    });
    const realFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => String(input).startsWith("https://api.github.com/") ? github.fetch(input, init) : realFetch(input, init));
    try {
      expect(await start(env)).toMatchObject({ image: "ghcr.io/owner/ai-implement-orchestrator:testing-abcdef0", alreadyActive: false });
      const statuses = github.calls.filter(call => call.path === "/repos/owner/repo/commits/abcdef0123456789/statuses");
      expect(statuses.map(call => call.headers.get("authorization"))).toEqual(["Bearer client-installation-token"]);
    } finally {
      fetchSpy.mockRestore();
      githubAuth.clearTokenCache();
      await call(env, "cancel", { requestedBy: "owner" });
    }
  });
  it.each(VARIANTS)("refuses success in an unrelated status context without hold or Fly (%s)", async label => {
    f = deployFixture(); const env = envs.get(label)!;
    const previous = await read(env);
    const mint = vi.spyOn(githubAuth, "mintSourceTokenOrJwt").mockResolvedValue({ token: "installation-token", authMode: "installation" });
    const github = fakeFetch({ "GET /repos/owner/repo/commits/abcdef0123456789/statuses": { json: [{ context: "ci", state: "success" }] } });
    const realFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => String(input).startsWith("https://api.github.com/") ? github.fetch(input, init) : realFetch(input, init));
    f.deps.imagePublished = vi.fn((target, commit, context) => githubImagePublished("app", "key", target, commit, context));
    try {
      expect(await start(env)).toEqual({ reason: "image-not-published" });
      expect(github.calls).toHaveLength(1);
      expect(await read(env)).toEqual(previous);
      expect(f.deps.setHold).not.toHaveBeenCalled();
      for (const flyCall of Object.values(f.deps.fly)) expect(flyCall).not.toHaveBeenCalled();
      expect(f.deps.flyctl).not.toHaveBeenCalled();
    } finally { fetchSpy.mockRestore(); mint.mockRestore(); }
  });
  it.each(VARIANTS)("deploys an image only on its own copy's status, so a fork's GHCR-only publish never drains a control-plane machine (%s)", async label => {
    const env = envs.get(label)!;
    const realFetch = globalThis.fetch;
    const mint = vi.spyOn(githubAuth, "mintSourceTokenOrJwt").mockResolvedValue({ token: "installation-token", authMode: "installation" });
    // The head's statuses as GitHub returns them, through the real status read index.ts wires in.
    const startWithStatuses = async (contexts: string[], config: Partial<SelfDeployConfig> = {}) => {
      f = deployFixture(); Object.assign(f.config, config);
      f.deps.imagePublished = vi.fn((target, commit, context) => githubImagePublished("app", "key", target, commit, context));
      const github = fakeFetch({ "GET /repos/owner/repo/commits/abcdef0123456789/statuses": { json: contexts.map(context => ({ context, state: "success" })) } });
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => String(input).startsWith("https://api.github.com/") ? github.fetch(input, init) : realFetch(input, init));
      try { return await start(env); } finally { fetchSpy.mockRestore(); }
    };
    try {
      // A fork's publish without FLY_IMAGE_PUSH_TOKEN: its GHCR copy is public, and the Fly image app never received the image.
      expect(await startWithStatuses(["orchestrator-image/public"], { imageApp: "owned-images" })).toEqual({ reason: "image-not-published" });
      expect(f.deps.setHold).not.toHaveBeenCalled();
      // A commit only Fly's image app holds, as the publish job before GHCR left it.
      expect(await startWithStatuses(["orchestrator-image/published"])).toEqual({ reason: "image-not-published" });
      expect(f.deps.setHold).not.toHaveBeenCalled();
      // Each copy's own status starts a deploy of that copy.
      expect(await startWithStatuses(["orchestrator-image/published"], { imageApp: "owned-images" })).toMatchObject({ image: "registry.fly.io/owned-images:testing-abcdef0", alreadyActive: false });
      await call(env, "cancel", { requestedBy: "owner" });
      expect(await startWithStatuses(["orchestrator-image/public"])).toMatchObject({ image: "ghcr.io/owner/ai-implement-orchestrator:testing-abcdef0", alreadyActive: false });
    } finally {
      mint.mockRestore();
      await call(env, "cancel", { requestedBy: "owner" });
    }
  });
  it.each(VARIANTS)("refuses missing images/auth, unknown head and missing configuration without hold or Fly (%s)", async label => {
    f = deployFixture(); const env = envs.get(label)!;
    const warnings = vi.spyOn(console, "warn");
    const previous = await read(env);
    for (const status of [null, "pending", "failure", "401", "403"]) {
      f.state.status = status;
      expect(await start(env)).toEqual({ reason: "image-not-published" });
    }
    for (const status of [401, 403]) expect(warnings.mock.calls.flat().join("\n")).toContain(`image check unauthorized HTTP ${status}`);
    warnings.mockRestore();
    // The status is read first, so an unpublished commit's image is never read.
    expect(f.deps.imageReadable).not.toHaveBeenCalled();
    f.state.head = null;
    expect(await start(env)).toEqual({ reason: "head-unknown" });
    f.config.flyDeployToken = undefined;
    expect(await start(env)).toEqual({ reason: "not-configured" });
    expect(await read(env)).toEqual(previous);
    expect(f.deps.setHold).not.toHaveBeenCalled();
    expect(f.deps.fly.listMachines).not.toHaveBeenCalled();
  });
  it.each(VARIANTS)("every drain probe must prove zero, including unknown results (%s)", async label => {
    const env = envs.get(label)!;
    for (const name of ["oldDeploymentInvocations", "unresolvedLaunches", "unresolvedTerminations", "activeOwners"] as const) {
      for (const count of [1, null]) {
        f = deployFixture(); f.state.work = false;
        const probes = f.deps.drainProbes("unused");
        probes[name] = async () => count;
        f.deps.drainProbes = vi.fn(() => probes);
        await start(env);
        await eventually(async () => vi.mocked(f.deps.drainProbes).mock.calls.length, n => n > 0, { label: "blocking probe" });
        expect((await read(env))?.phase).toBe("draining");
        expect(f.deps.fly.updateMachine).not.toHaveBeenCalled();
        await call(env, "cancel", { requestedBy: "owner" });
      }
    }
  });
  it("cancel clears the hold and its stale timer cannot advance a new deploy in either variant", async () => {
    const fixture = deployFixture();
    fixture.deps.limits!.drainPollMs = 500;
    const local = await startVariants([createSelfDeploy(fixture.deps)]);
    try { for (const env of local.values()) {
      await start(env);
      const pending = await eventually(() => queryInvocations(env.adminAPIBaseUrl(), "target_service_name = 'SelfDeploy' AND target_handler_name = 'checkDrain' AND status = 'scheduled'"), rows => rows.length > 0, { label: "old drain timer" });
      const oldTimerId = String(pending[0].id);
      expect(await call(env, "cancel", { requestedBy: "owner" })).toEqual({ cancelled: true });
      await terminal(env, fixture, "cancelled");
      expect(fixture.state.held).toBe(false);
      expect(await call(env, "cancel", { requestedBy: "owner" })).toEqual({ cancelled: false, reason: "no-active-deploy" });
      await start(env);
      await eventually(() => queryInvocations(env.adminAPIBaseUrl(), `id = '${oldTimerId}'`), rows => rows[0]?.status === "completed", { label: "stale timer completed" });
      expect(vi.mocked(fixture.deps.drainProbes).mock.calls.flat()).not.toContain(oldTimerId);
      expect((await read(env))?.phase).toBe("draining");
      await call(env, "cancel", { requestedBy: "owner" });
    } } finally { await stopAll(local); }
  }, 60_000);
  it.each(VARIANTS)("honors control plane config ownership and verify times out after five reads (%s)", async label => {
    f = deployFixture(); const env = envs.get(label)!;
    const warnings = vi.spyOn(console, "warn");
    await setOptions(env, true);
    f.config.imageApp = "owned-images"; f.state.work = false; f.state.commit = "old";
    await start(env);
    await terminal(env, f, "failed", "verify-timeout");
    expect(warnings.mock.calls.flat().filter(line => String(line).includes("apply fly.toml refused: control plane owns machine config"))).toHaveLength(1);
    warnings.mockRestore();
    await setOptions(env, false);
    expect((await read(env))?.reason).toBe("verify-timeout");
    expect(f.state.reads).toBe(5);
    expect(f.deps.flyctl).not.toHaveBeenCalled();
    expect(f.deps.fly.updateMachine).toHaveBeenCalledOnce();
    expect(f.state.held).toBe(false);
  });
  it.each(VARIANTS)("builds KG images with source stamps and secret (%s)", async label => {
    f = deployFixture(); const env = envs.get(label)!;
    f.config.kgSourceRepo = "owner/kg"; f.state.work = false;
    const timers = vi.spyOn(globalThis, "setTimeout");
    const requests = vi.spyOn(globalThis, "fetch");
    try {
      await start(env); await terminal(env, f, "succeeded");
      expect(f.deps.imagePublished).not.toHaveBeenCalled();
      expect(f.deps.flyctl).toHaveBeenCalledOnce();
      const args = vi.mocked(f.deps.flyctl).mock.calls[0][1];
      expect(args.slice(0, 3)).toEqual(["deploy", "--remote-only", "--no-cache"]);
      expect(args).not.toContain("--build-only");
      expect(args).not.toContain("--push");
      expect(f.deps.fly.updateMachine).not.toHaveBeenCalled();
      expect(f.deps.flyctl).toHaveBeenCalledWith(expect.anything(), expect.arrayContaining(["--image-label", "deploy-abcdef0", "kg_token=secret-kg", `SOURCE_COMMIT=${COMMIT}`, "SOURCE_REPO=owner/repo", "SOURCE_BRANCH=testing"]), "secret-fly", expect.any(AbortSignal));
      expect(timers).toHaveBeenCalledWith(expect.any(Function), 20 * 60_000);
      expect(requests.mock.calls.map(([url]) => String(url))).not.toEqual(expect.arrayContaining([expect.stringContaining("registry.fly.io/v2")]));
    } finally { timers.mockRestore(); requests.mockRestore(); }
  });
  it.each(VARIANTS)("retries published Machines conflicts and rate limits (%s)", async label => {
    const env = envs.get(label)!;
    for (const status of [409, 429]) {
      f = deployFixture(); f.state.work = false;
      const update = async (_token: string, _app: string, _id: string, config: typeof f.machine.config) => { f.machine.config = structuredClone(config); };
      vi.mocked(f.deps.fly.updateMachine)
        .mockRejectedValueOnce(Object.assign(new Error("lease busy"), { status }))
        .mockRejectedValueOnce(Object.assign(new Error("lease busy"), { status }))
        .mockImplementationOnce(update);
      await start(env);
      // Verification can finish between status polls. The terminal outcome also
      // proves apply completed, without requiring observation of a transient phase.
      await terminal(env, f, "succeeded");
      expect(f.deps.fly.updateMachine).toHaveBeenCalledTimes(3);
      expect(f.deps.flyctl).not.toHaveBeenCalled();
    }
  });
  it.each(VARIANTS)("logs sanitized fixed failures and passes durable notice detail (%s)", async label => {
    const env = envs.get(label)!;
    for (const status of [400, 401, 403, 404, 422]) {
      f = deployFixture(); f.state.work = false;
      const error = new Error(`invalid config (${status}) secret-fly {"token":"other-secret"} /machines?access_token=query-secret https://fly.test/?token=hidden\nargv flyctl --token hidden`);
      // Exercise the structured API status as well as older message-only errors.
      vi.mocked(f.deps.fly.updateMachine).mockRejectedValue(status === 422 ? Object.assign(error, { status }) : error);
      const log = vi.spyOn(console, "warn");
      try {
        await start(env); const record = await terminal(env, f, "failed", "apply-failed");
        expect(f.deps.fly.updateMachine).toHaveBeenCalledOnce();
        const detail = vi.mocked(f.deps.onOutcome).mock.calls[0][1]!;
        expect(detail).toContain(`updateMachine HTTP ${status}`);
        expect(detail).not.toMatch(/secret-fly|other-secret|query-secret|access_token|hidden|https:|\n|--token/);
        expect(log.mock.calls.flat().filter(line => String(line).includes(` ${record!.deployId} apply error `)))
          .toEqual([`[self-deploy] ${record!.deployId} apply error ${detail}`]);
        expect(f.state.held).toBe(false);
      } finally { log.mockRestore(); }
    }
  });
  it.each(VARIANTS)("attributes every apply operation and forwards sanitized notice detail (%s)", async label => {
    const env = envs.get(label)!;
    for (const operation of ["listMachines", "getMachine", "built flyctl deploy", "flyctl deploy"] as const) {
      f = deployFixture(); f.state.work = false;
      const raw = 'invalid (422) {"password":"quoted-secret"} /machines?key=query-secret Bearer bearer-secret --token argv-secret';
      const error = new Error(operation === "built flyctl deploy" ? "x".repeat(250) : raw);
      if (operation === "built flyctl deploy") f.config.kgSourceRepo = "owner/kg";
      if (operation === "flyctl deploy") await setOptions(env, true);
      if (operation === "listMachines" || operation === "getMachine") vi.mocked(f.deps.fly[operation]).mockRejectedValue(error);
      else vi.mocked(f.deps.flyctl).mockRejectedValue(error);
      const outcome = createSelfDeployOutcomeHandler({ notifyType: "slack", notifyWebhookUrl: "https://notice.test", kgSidecarUrl: "" });
      const original = f.deps.onOutcome;
      f.deps.onOutcome = vi.fn(async (record, detail) => {
        await original(record, detail);
        await outcome(record, detail);
      });
      const notice = vi.spyOn(notify, "notifyDeploy").mockResolvedValue(undefined);
      const log = vi.spyOn(console, "warn");
      try {
        await start(env);
        const record = await terminal(env, f, "failed", "apply-failed");
        const detail = vi.mocked(f.deps.onOutcome).mock.calls[0][1]!;
        const prefix = `${operation.replace("built ", "")} HTTP ${operation === "built flyctl deploy" ? "unknown" : "422"} `;
        expect(detail.startsWith(prefix)).toBe(true);
        if (operation === "built flyctl deploy") expect(detail.slice(prefix.length)).toHaveLength(200);
        expect(detail.slice(prefix.length).length).toBeLessThanOrEqual(200);
        expect(detail).not.toMatch(/quoted-secret|query-secret|bearer-secret|argv-secret|\?|--token/);
        const lines = log.mock.calls.flat().filter(line => String(line).includes(` ${record!.deployId} apply error `));
        expect(lines).toEqual([`[self-deploy] ${record!.deployId} apply error ${detail}`]);
        expect(notice).toHaveBeenCalledWith("slack", "https://notice.test", expect.objectContaining({
          kind: "deploy-failed", detail: `apply-failed: ${detail}`,
        }));
        expect(record!.reason).toBe("apply-failed");
      } finally {
        notice.mockRestore(); log.mockRestore();
        if (operation === "flyctl deploy") await setOptions(env, false);
      }
    }
  });
  it.each(VARIANTS)("preserves production flyctl failure diagnostics (%s)", async label => {
    const env = envs.get(label)!;
    for (const [message, status] of [
      ["[deploy] flyctl exited 1", "unknown"],
      ["[deploy] flyctl failed to start: spawn /tmp/flyctl ENOENT", "unknown"],
      ["[deploy] flyctl timed out after 10m", "unknown"],
      ["SelfDeploy flyctl deadline exceeded", "unknown"],
      ["[deploy] flyctl download failed: HTTP 404", "404"],
    ]) {
      f = deployFixture(); f.state.work = false; f.config.kgSourceRepo = "owner/kg";
      vi.mocked(f.deps.flyctl).mockRejectedValue(new Error(`${message} command: flyctl deploy --token secret-fly --build-secret kg_token=secret-kg`));
      const log = vi.spyOn(console, "warn");
      try {
        await start(env); const record = await terminal(env, f, "failed", "apply-failed");
        const detail = `flyctl deploy HTTP ${status} ${message} [command redacted]`;
        expect(detail).not.toMatch(/secret-fly|secret-kg/);
        expect(f.deps.onOutcome).toHaveBeenCalledWith(record, detail);
        expect(log.mock.calls.flat()).toContain(`[self-deploy] ${record!.deployId} apply error ${detail}`);
        expect(f.deps.flyctl).toHaveBeenCalledOnce();
      } finally { log.mockRestore(); }
    }
  });
  it("replays legacy exhausted apply effects and clears the hold", async () => {
    const fixture = deployFixture(); fixture.state.work = false;
    const interrupted = gate("legacy exhausted apply");
    let attempts = 0;
    // Reproduce the old effect's retry-exhausted journal, then interrupt before finish.
    const current = createSelfDeploy(fixture.deps);
    const legacy = restate.object({ name: "SelfDeploy", handlers: {
      verify: restate.handlers.object.exclusive({ ingressPrivate: true }, async () => {}),
      status: restate.handlers.object.shared(async (ctx: restate.ObjectSharedContext) => ({
        deploy: await ctx.get<SelfDeployRecord>("deploy"), options: { applyFlyToml: false },
      })),
      apply: restate.handlers.object.exclusive({ ingressPrivate: true }, async (ctx: restate.ObjectContext) => {
        const record = (await ctx.get<SelfDeployRecord>("deploy"))!;
        ctx.objectSendClient(current, ctx.key).verify({ attempt: 1 }, restate.rpc.sendOpts({
          delay: fixture.deps.limits!.verifyInitialMs!, headers: { "self-deploy-id": record.deployId },
        }));
        await ctx.get("options");
        await ctx.run("apply policy", () => "image");
        try {
          await ctx.run("apply image", async () => { attempts++; throw new Error("legacy build failed"); },
            { maxRetryAttempts: 3, initialRetryInterval: 100, maxRetryInterval: 1_000 });
        } catch (error) {
          if (!(error instanceof restate.TerminalError)) throw error;
          await interrupted.wait();
        }
      }),
    } });
    const driver = restate.service({ name: "LegacyApplyDriver", handlers: {
      invoke: async (ctx: restate.Context) => {
        await ctx.objectClient(current, "test-app").apply(restate.rpc.opts({ headers: { "self-deploy-id": "legacy" } }));
      },
    } });
    const env = await startRetryEnabled([legacy, driver]);
    let replacement: Awaited<ReturnType<typeof replaceEndpoint>> | undefined;
    try {
      fixture.state.held = true;
      await setObjectState(env.adminAPIBaseUrl(), "SelfDeploy", "test-app", "deploy", {
        deployId: "legacy", phase: "applying", target: { repo: "owner/repo", branch: "testing", commit: COMMIT, image: "image", source: "published" },
        requestedBy: "owner", startedAt: 1, finishedAt: null, reason: null,
      } satisfies SelfDeployRecord);
      const invocation = callService(env.baseUrl(), "LegacyApplyDriver", "invoke", {});
      void invocation.catch(() => undefined);
      await interrupted.reached();
      expect(attempts).toBe(3);
      expect(fixture.state.held).toBe(true);
      replacement = await replaceEndpoint(env, [current, driver]);
      await env.startedRestateServer.restart();
      const record = await phase(env, "failed");
      await eventually(() => fixture.state.outcomes.length, n => n === 1);
      expect(record?.reason).toBe("apply-failed");
      expect(fixture.deps.onOutcome).toHaveBeenCalledWith(record, undefined);
      expect(attempts).toBe(3);
      expect(fixture.deps.fly.listMachines).not.toHaveBeenCalled();
      expect(fixture.deps.setHold).toHaveBeenLastCalledWith(false);
      expect(fixture.deps.onOutcome).toHaveBeenCalledOnce();
    } finally {
      interrupted.release(); replacement?.close(); await env.stop();
    }
  }, 60_000);
  it.each(VARIANTS)("releases hold after exhausting Machines rate limits (%s)", async label => {
    f = deployFixture(); f.state.work = false;
    vi.mocked(f.deps.fly.updateMachine).mockRejectedValue(Object.assign(new Error("rate limited"), { status: 429 }));
    await start(envs.get(label)!); await terminal(envs.get(label)!, f, "failed", "apply-failed");
    expect(f.deps.fly.updateMachine).toHaveBeenCalledTimes(3);
    expect(f.deps.flyctl).not.toHaveBeenCalled();
    expect(f.state.held).toBe(false);
  });
  it.each(VARIANTS)("recovers a rejected built deploy when machines already run the target (%s)", async label => {
    f = deployFixture(); const env = envs.get(label)!;
    f.config.kgSourceRepo = "owner/kg"; f.state.work = false;
    vi.mocked(f.deps.flyctl).mockImplementation(async record => {
      f.machine.config.image = record.target.image;
      throw new Error("release stopped this process");
    });
    await start(env);
    await terminal(env, f, "succeeded");
    expect(f.deps.flyctl).toHaveBeenCalledOnce();
    expect(f.deps.fly.listMachines).toHaveBeenCalledTimes(2);
    expect(f.deps.fly.getMachine).toHaveBeenCalledTimes(2);
    expect(f.deps.fly.updateMachine).not.toHaveBeenCalled();
  });
  it.each(VARIANTS)("fails after one built deploy attempt and releases the hold (%s)", async label => {
    f = deployFixture(); const env = envs.get(label)!;
    f.config.kgSourceRepo = "owner/kg"; f.state.work = false;
    vi.mocked(f.deps.flyctl).mockRejectedValue(new Error("target commit does not compile"));
    await start(env); await terminal(env, f, "failed", "apply-failed");
    expect(f.deps.flyctl).toHaveBeenCalledOnce();
    expect(f.deps.fly.updateMachine).not.toHaveBeenCalled();
    expect(f.state.held).toBe(false);
    // The exclusive lock is released, so another request can be handled.
    expect(await call(env, "cancel", { requestedBy: "owner" })).toEqual({ cancelled: false, reason: "no-active-deploy" });
  });
  it("bounds stalled builds and aborts their executors in both variants", async () => {
    const fixture = deployFixture(); fixture.config.kgSourceRepo = "owner/kg"; fixture.state.work = false;
    fixture.deps.limits!.flyctlTimeoutMs = 50;
    const signals: AbortSignal[] = [];
    fixture.deps.flyctl = vi.fn(async (_record, _args, _token, signal) => {
      signals.push(signal);
      await new Promise(() => {});
    });
    const local = await startVariants([createSelfDeploy(fixture.deps)]);
    try { for (const env of local.values()) {
      signals.length = 0;
      await start(env); await terminal(env, fixture, "failed", "apply-failed");
      expect(signals).toHaveLength(1);
      expect(signals.every(signal => signal.aborted)).toBe(true);
      expect(fixture.state.held).toBe(false);
    } } finally { await stopAll(local); }
  }, 60_000);
  it("keeps a build running beyond the server's inactivity and abort timeouts in both variants", async () => {
    const fixture = deployFixture(); fixture.config.kgSourceRepo = "owner/kg"; fixture.state.work = false;
    // The server's timeouts default to one minute each. These servers use two seconds each, so the build outlasts
    // both in seconds; only the `apply` handler's own timeouts (65 and 70 minutes) keep it alive.
    const local = await startVariants([createSelfDeploy(fixture.deps)], { invokerTimeouts: { inactivity: "500ms", abort: "500ms" } });
    try { for (const env of local.values()) {
      fixture.machine.config.image = "old";
      const build = gate("long build");
      fixture.deps.flyctl = vi.fn(() => build.wait());
      await start(env); await build.reached();
      try {
        const started = Date.now();
        // More than twice the two timeouts together. The CLI stays opaque throughout.
        await eventually(() => Date.now() - started, elapsed => elapsed >= 2_500, { timeoutMs: 8_000, intervalMs: 100, label: "build beyond the server's timeouts" });
        expect((await read(env))?.phase).toBe("applying");
        expect(fixture.state.held).toBe(true);
        expect(fixture.deps.flyctl).toHaveBeenCalledOnce();
      } finally { build.release(); }
      await terminal(env, fixture, "succeeded");
      expect(fixture.deps.flyctl).toHaveBeenCalledOnce();
      expect(fixture.state.held).toBe(false);
    } } finally { await stopAll(local); }
  }, 60_000);
  it.each(VARIANTS)("a Fly 4xx ends failed and clears the hold (%s)", async label => {
    f = deployFixture(); const env = envs.get(label)!; f.state.work = false;
    vi.mocked(f.deps.fly.updateMachine).mockRejectedValue(Object.assign(new Error("denied"), { status: 403 }));
    await start(env); await terminal(env, f, "failed", "apply-failed");
    expect((await read(env))?.reason).toBe("apply-failed"); expect(f.state.held).toBe(false);
  });
  describe("apply waits for a newly pushed image that Fly cannot see yet", () => {
    // Limits are read when the object is created, so this describe starts its own environments.
    const fixture = deployFixture();
    fixture.state.work = false;
    fixture.deps.limits!.imageWaitMs = 1;
    fixture.deps.limits!.imageWaitTries = 5;
    let local: Map<string, RestateEnvironment>;
    beforeAll(async () => { local = await startVariants([createSelfDeploy(fixture.deps)]); }, 60_000);
    afterAll(async () => stopAll(local));
    const startLocal = (env: RestateEnvironment) => {
      fixture.machine.config.image = "old";
      return callObject<SelfDeployStartResult>(env.baseUrl(), "SelfDeploy", "test-app", "start", { branch: "testing", requestedBy: "owner" });
    };
    const update = async (_token: string, _app: string, _id: string, config: typeof fixture.machine.config) => { fixture.machine.config = structuredClone(config); };
    it.each(VARIANTS)("waits for an image Fly cannot see yet, then updates the machine without a build (%s)", async label => {
      const env = local.get(label)!;
      vi.mocked(fixture.deps.fly.updateMachine).mockReset()
        .mockRejectedValueOnce(imageNotVisible())
        .mockRejectedValueOnce(imageNotVisible())
        .mockImplementationOnce(update);
      await startLocal(env); await terminal(env, fixture, "succeeded");
      expect(fixture.deps.fly.updateMachine).toHaveBeenCalledTimes(3);
      expect(fixture.deps.flyctl).not.toHaveBeenCalled();
    });
    it.each(VARIANTS)("fails apply-failed after the image wait limit, naming the error and releasing the hold (%s)", async label => {
      const env = local.get(label)!;
      vi.mocked(fixture.deps.fly.updateMachine).mockReset().mockRejectedValue(imageNotVisible());
      await startLocal(env); await terminal(env, fixture, "failed", "apply-failed");
      const detail = vi.mocked(fixture.deps.onOutcome).mock.calls.at(-1)![1]!;
      expect(detail).toContain("failed to get manifest");
      expect(detail).toContain("not found");
      // Waits are counted apart from the three ordinary attempts.
      expect(vi.mocked(fixture.deps.fly.updateMachine).mock.calls.length).toBe(6);
      expect(fixture.state.held).toBe(false);
      expect(fixture.deps.flyctl).not.toHaveBeenCalled();
    });
    it.each(VARIANTS)("a 400 with another text is final after one call (%s)", async label => {
      const env = local.get(label)!;
      vi.mocked(fixture.deps.fly.updateMachine).mockReset().mockRejectedValue(Object.assign(
        new Error("Failed to update machine m1 (400): unauthorized"), { status: 400 }));
      await startLocal(env); await terminal(env, fixture, "failed", "apply-failed");
      expect(fixture.deps.fly.updateMachine).toHaveBeenCalledOnce();
      expect(fixture.state.held).toBe(false);
    });
  });
  it.each(VARIANTS)("uses detached fly.toml mode only for independently owned machines (%s)", async label => {
    f = deployFixture(); const env = envs.get(label)!; f.state.work = false;
    await setOptions(env, true);
    await start(env); await terminal(env, f, "succeeded");
    await setOptions(env, false);
    expect(f.deps.fly.updateMachine).not.toHaveBeenCalled();
    expect(f.deps.flyctl).toHaveBeenCalledWith(expect.anything(), ["deploy", "--image", "ghcr.io/owner/ai-implement-orchestrator:testing-abcdef0", "--detach", "--app", "test-app"], "secret-fly", expect.any(AbortSignal));
  });
  it.each(VARIANTS)("setOptions defaults off, persists across a restart and is refused when the control plane owns the machine (%s)", async label => {
    f = deployFixture(); const env = envs.get(label)!;
    expect((await call<SelfDeployStatus>(env, "status")).options).toEqual({ applyFlyToml: false, buildOnFly: false });
    f.config.imageApp = "owned-images";
    expect(await setOptions(env, true)).toEqual({ ok: false, reason: "apply-fly-toml-refused" });
    expect((await call<SelfDeployStatus>(env, "status")).options).toEqual({ applyFlyToml: false, buildOnFly: false });
    expect(await setOptions(env, false)).toEqual({ ok: true, options: { applyFlyToml: false, buildOnFly: false } });
    delete f.config.imageApp;
    expect(await setOptions(env, true)).toEqual({ ok: true, options: { applyFlyToml: true, buildOnFly: false } });
    await replaceEndpoint(env, [object()]);
    expect((await call<SelfDeployStatus>(env, "status")).options).toEqual({ applyFlyToml: true, buildOnFly: false });
    await setOptions(env, false);
  });
  it.each(VARIANTS)("a one-field setOptions patch keeps the other option, also with the control plane's image app (%s)", async label => {
    f = deployFixture(); const env = envs.get(label)!;
    expect(await patchOptions(env, { buildOnFly: true })).toEqual({ ok: true, options: { applyFlyToml: false, buildOnFly: true } });
    await replaceEndpoint(env, [object()]);
    expect((await call<SelfDeployStatus>(env, "status")).options).toEqual({ applyFlyToml: false, buildOnFly: true });
    expect(await patchOptions(env, { applyFlyToml: true })).toEqual({ ok: true, options: { applyFlyToml: true, buildOnFly: true } });
    expect(await patchOptions(env, { applyFlyToml: false })).toEqual({ ok: true, options: { applyFlyToml: false, buildOnFly: true } });
    f.config.imageApp = "owned-images";
    expect(await patchOptions(env, { applyFlyToml: true })).toEqual({ ok: false, reason: "apply-fly-toml-refused" });
    expect(await patchOptions(env, { buildOnFly: true })).toEqual({ ok: true, options: { applyFlyToml: false, buildOnFly: true } });
    expect(await patchOptions(env, { buildOnFly: false })).toEqual({ ok: true, options: { applyFlyToml: false, buildOnFly: false } });
  });
  describe("build on Fly", () => {
    const OWN = "registry.fly.io/test-app:testing-abcdef0";
    const RUNNER = "registry.fly.io/sessions-app:runner-testing-abcdef0";
    const prepare = async (env: RestateEnvironment, opts: { sessions?: boolean; imageApp?: boolean } = {}) => {
      f = deployFixture(); f.state.work = false; f.state.status = null; f.state.readable = false;
      if (opts.sessions !== false) { f.config.flySessionsApp = "sessions-app"; f.config.flySessionsToken = "secret-sessions"; }
      if (opts.imageApp) f.config.imageApp = "owned-images";
      await patchOptions(env, { buildOnFly: true });
    };
    // The option is durable per object key, so every scenario restores the default-off path for the tests after it.
    afterEach(async () => { for (const env of envs.values()) await patchOptions(env, { buildOnFly: false }); });
    const buildJournals = async (env: RestateEnvironment) => {
      const rows = await queryInvocations(env.adminAPIBaseUrl(), "target_service_name = 'SelfDeploy' AND target_handler_name = 'buildImages' AND status = 'completed'");
      expect(rows.length).toBeGreaterThan(0);
      return (await Promise.all(rows.map(async row => journalText(await journalEntries(env.adminAPIBaseUrl(), String(row.id)))))).join("\n");
    };
    const builds = () => vi.mocked(f.deps.flyctl).mock.calls.map(([, args, token]) => ({ args, token, dockerfile: args[args.indexOf("--dockerfile") + 1], registry: args.find(a => a.startsWith("BASE_REGISTRY="))!.split("=")[1], runnerImage: args.find(a => a.startsWith("RUNNER_IMAGE=")) }));
    it.each(VARIANTS.flatMap(([variant]) => [false, true].map(imageApp => [variant, imageApp] as const)))("builds the runner, then the orchestrator, before any hold, then updates the machine (%s, imageApp %s)", async (label, imageApp) => {
      const env = envs.get(label)!; await prepare(env, { imageApp });
      const heldDuring: boolean[] = [];
      f.deps.flyctl = vi.fn(async () => { heldDuring.push(f.state.held); });
      const started = await start(env);
      expect(started).toMatchObject({ alreadyActive: false, image: OWN });
      await terminal(env, f, "succeeded");
      expect(builds().map(b => [b.dockerfile, b.token, b.registry, b.runnerImage])).toEqual([
        ["Dockerfile.session", "secret-sessions", "docker.io", undefined],
        ["Dockerfile", "secret-fly", "docker.io", `RUNNER_IMAGE=${RUNNER}`],
      ]);
      expect(heldDuring).toEqual([false, false]);
      expect(f.deps.imagePublished).not.toHaveBeenCalled(); expect(f.deps.imageReadable).not.toHaveBeenCalled();
      expect(vi.mocked(f.deps.setHold).mock.calls.filter(([held]) => held)).toHaveLength(1);
      expect(f.deps.fly.updateMachine).toHaveBeenCalledTimes(1);
      expect(f.deps.fly.updateMachine).toHaveBeenCalledWith("secret-fly", "test-app", "m1", expect.objectContaining({ image: OWN }));
      expect((await read(env))).not.toHaveProperty("building");
    });
    it.each(VARIANTS)("records building without a hold while the build runs (%s)", async label => {
      const env = envs.get(label)!; await prepare(env);
      const g = gate("build runs"); f.deps.flyctl = vi.fn(async () => { await g.wait(); });
      try {
        await start(env); await g.reached();
        expect(await read(env)).toMatchObject({ phase: "draining", building: true });
        expect(f.state.held).toBe(false);
      } finally { g.release(); }
      await terminal(env, f, "succeeded");
    });
    it.each(VARIANTS)("tries mirror.gcr.io after a failed docker.io build and the orchestrator starts at the source that worked (%s)", async label => {
      const env = envs.get(label)!; await prepare(env);
      f.deps.flyctl = vi.fn(async (_r, args) => { if (args.includes("Dockerfile.session") && args.includes("BASE_REGISTRY=docker.io")) throw new Error("flyctl exited 1"); });
      const logs = vi.spyOn(console, "log");
      const warnings = vi.spyOn(console, "warn");
      let deployId = "";
      let warningCalls: unknown[][] = [];
      let logCalls: unknown[][] = [];
      try {
        deployId = (await start(env) as { deployId: string }).deployId;
        await terminal(env, f, "succeeded");
      } finally {
        // mockRestore clears the call history, so copy it before restoring.
        warningCalls = [...warnings.mock.calls];
        logCalls = [...logs.mock.calls];
        logs.mockRestore(); warnings.mockRestore();
      }
      expect(builds().map(b => [b.dockerfile, b.registry, b.runnerImage])).toEqual([
        ["Dockerfile.session", "docker.io", undefined], ["Dockerfile.session", "mirror.gcr.io", undefined], ["Dockerfile", "mirror.gcr.io", `RUNNER_IMAGE=${RUNNER}`],
      ]);
      // A failed try is one warning that names it; each successful try is one line. Both are
      // written inside the step, so a replay does not write them again.
      const buildLines = (calls: unknown[][]) => calls.flat().map(String).filter(line => line.includes("[self-deploy]") && line.includes("build "));
      expect(buildLines(warningCalls)).toEqual([`[self-deploy] ${deployId} build runner from docker.io: flyctl exited 1`]);
      expect(buildLines(logCalls)).toEqual([
        `[self-deploy] ${deployId} build runner from mirror.gcr.io succeeded`,
        `[self-deploy] ${deployId} build orchestrator from mirror.gcr.io succeeded`,
      ]);
    });
    it.each(VARIANTS)("continues with an empty RUNNER_IMAGE when the runner build fails (%s)", async label => {
      const env = envs.get(label)!; await prepare(env);
      f.deps.flyctl = vi.fn(async (_r, args, token) => { if (args.includes("Dockerfile.session")) throw new Error(`flyctl exited 1 token=${token} secret-fly secret-sessions`); });
      await start(env); await terminal(env, f, "succeeded");
      expect(builds().filter(b => b.dockerfile === "Dockerfile").map(b => [b.registry, b.runnerImage])).toEqual([["docker.io", "RUNNER_IMAGE="]]);
      const journal = await buildJournals(env);
      expect(journal).toContain("build runner from mirror.gcr.io");
      for (const secret of ["secret-fly", "secret-sessions"]) expect(journal).not.toContain(secret);
    });
    it.each(VARIANTS)("builds no runner image without a sessions app or token (%s)", async label => {
      const env = envs.get(label)!; await prepare(env, { sessions: false });
      await start(env); await terminal(env, f, "succeeded");
      expect(builds().map(b => [b.dockerfile, b.runnerImage])).toEqual([["Dockerfile", "RUNNER_IMAGE="]]);
      f.config.flySessionsApp = "sessions-app";
      f.deps.flyctl = vi.fn(async () => {});
      await start(env); await terminal(env, f, "succeeded");
      expect(builds().map(b => b.dockerfile)).toEqual(["Dockerfile"]);
    });
    it.each(VARIANTS)("ends failed with apply-failed, no hold and no machine change when the orchestrator build fails, without any token in the detail or logs (%s)", async label => {
      const env = envs.get(label)!; await prepare(env);
      const logs: string[] = [];
      const spies = (["log", "info", "warn", "error"] as const).map(m => vi.spyOn(console, m).mockImplementation((...a) => { logs.push(a.join(" ")); }));
      f.deps.flyctl = vi.fn(async (_r, args, token) => { if (args.includes("Dockerfile")) throw new Error(`flyctl exited 1 token=${token} secret-fly secret-sessions`); });
      try {
        await start(env);
        const record = await terminal(env, f, "failed", "apply-failed");
        expect(record).not.toHaveProperty("building");
      } finally { spies.forEach(spy => spy.mockRestore()); }
      expect(f.state.held).toBe(false);
      expect(vi.mocked(f.deps.setHold).mock.calls.filter(([held]) => held)).toHaveLength(0);
      expect(f.deps.fly.updateMachine).not.toHaveBeenCalled();
      const detail = vi.mocked(f.deps.onOutcome).mock.calls.at(-1)![1]!;
      expect(detail).toContain("build orchestrator from mirror.gcr.io");
      const journal = await buildJournals(env);
      expect(journal).toContain("build orchestrator from mirror.gcr.io");
      for (const secret of ["secret-fly", "secret-sessions"]) expect(journal).not.toContain(secret);
      for (const text of [detail, ...logs, JSON.stringify(await read(env))]) for (const secret of ["secret-fly", "secret-sessions"]) expect(text).not.toContain(secret);
    });
    it.each(VARIANTS)("answers status and alreadyActive during a build, cancels without building, and ignores a late result (%s)", async label => {
      const env = envs.get(label)!; await prepare(env);
      const g = gate("build runs"); f.deps.flyctl = vi.fn(async () => { await g.wait(); });
      let started: SelfDeployStartResult;
      const lateResults = () => queryInvocations(env.adminAPIBaseUrl(), "target_service_name = 'SelfDeploy' AND target_handler_name = 'imagesBuilt' AND status = 'completed'");
      const before = (await lateResults()).length;
      try {
        started = await start(env); await g.reached();
        expect((await read(env))?.building).toBe(true);
        expect(await start(env)).toMatchObject({ deployId: (started as { deployId: string }).deployId, alreadyActive: true });
        expect(await call(env, "cancel", { requestedBy: "owner" })).toEqual({ cancelled: true });
        const cancelled = await read(env);
        expect(cancelled).toMatchObject({ phase: "cancelled" }); expect(cancelled).not.toHaveProperty("building");
      } finally { g.release(); }
      await eventually(async () => vi.mocked(f.deps.flyctl).mock.calls.length, n => n >= 2, { label: "released builds finish" });
      // Only this build's result raises the completed count past the one taken before it started.
      await eventually(lateResults, rows => rows.length > before, { label: "late result delivered" });
      expect(await read(env)).toMatchObject({ phase: "cancelled" });
      expect(vi.mocked(f.deps.setHold).mock.calls.filter(([held]) => held)).toHaveLength(0);
      expect(f.deps.fly.updateMachine).not.toHaveBeenCalled();
      expect(f.state.outcomes).toHaveLength(1);
    });
    it.each(VARIANTS)("a cancelled build cannot change a replacement deploy, and the replacement's drain waits for it (%s)", async label => {
      const env = envs.get(label)!; await prepare(env);
      const uri = `http://127.0.0.1:${env.endpointPort()}`;
      f.deps.drainProbes = vi.fn(own => ({
        oldDeploymentInvocations: () => queryNonCompletedInvocations(fetch, env.adminAPIBaseUrl(), uri, { excludeInvocationId: own }),
        unresolvedLaunches: async () => 0, unresolvedTerminations: async () => 0, activeOwners: async () => 0,
      }));
      const g = gate("old build runs"); f.deps.flyctl = vi.fn(async () => { await g.wait(); });
      let replacementId: string;
      try {
        const first = await start(env) as { deployId: string };
        await g.reached();
        expect(await call(env, "cancel", { requestedBy: "owner" })).toEqual({ cancelled: true });
        // The replacement takes the plain path: published image, hold, then a drain that must see the old build still running.
        await patchOptions(env, { buildOnFly: false });
        f.state.status = "success"; f.state.readable = true;
        const second = await start(env) as { deployId: string; alreadyActive: boolean };
        expect(second.alreadyActive).toBe(false); expect(second.deployId).not.toBe(first.deployId);
        replacementId = second.deployId;
        await eventually(async () => vi.mocked(f.deps.drainProbes).mock.calls.length, n => n >= 2, { label: "replacement drain polled" });
        expect(await read(env)).toMatchObject({ deployId: replacementId, phase: "draining" });
        expect(f.state.held).toBe(true);
        expect(f.deps.fly.updateMachine).not.toHaveBeenCalled();
      } finally { g.release(); }
      const lateResults = () => queryInvocations(env.adminAPIBaseUrl(), "target_service_name = 'SelfDeploy' AND target_handler_name = 'imagesBuilt' AND status = 'completed'");
      await eventually(lateResults, rows => rows.length > 0, { label: "late result delivered" });
      // Once the old build is gone the drain can finish, and the replacement is the only deploy that ever applied.
      const record = await terminal(env, f, "succeeded");
      expect(record).toMatchObject({ deployId: replacementId });
      expect(vi.mocked(f.deps.setHold).mock.calls.filter(([held]) => held)).toHaveLength(1);
      expect(f.deps.fly.updateMachine).toHaveBeenCalledTimes(1);
    });
  });
  it.each(VARIANTS)("already-target machines need no update (%s)", async label => {
    f = deployFixture(); const env = envs.get(label)!; f.state.work = false;
    f.machine.config.image = "ghcr.io/owner/ai-implement-orchestrator:testing-abcdef0";
    await start(env); await terminal(env, f, "succeeded");
    expect(f.deps.fly.updateMachine).not.toHaveBeenCalled();
  });
  it.each(VARIANTS.flatMap(([variant]) => (["applying", "verifying"] as const).map(phase => [variant, phase] as const)))("applying and verifying are deduplicated and cannot be cancelled (%s, %s)", async (label, current) => {
    f = deployFixture(); const env = envs.get(label)!;
    const record: SelfDeployRecord = { deployId: `seed-${current}`, phase: current, target: { repo: "owner/repo", branch: "testing", commit: COMMIT, image: "image", source: "published" }, requestedBy: "owner", startedAt: 1, finishedAt: null, reason: null };
    await setObjectState(env.adminAPIBaseUrl(), "SelfDeploy", "test-app", "deploy", record);
    expect(await start(env)).toEqual({ deployId: record.deployId, commit: COMMIT, image: "image", alreadyActive: true });
    expect(await call(env, "cancel", { requestedBy: "owner" })).toEqual({ cancelled: false, reason: "too-late" });
    expect(f.deps.head).not.toHaveBeenCalled();
    await setObjectState(env.adminAPIBaseUrl(), "SelfDeploy", "test-app", "deploy", { ...record, phase: "cancelled" });
  });
  it.each(VARIANTS)("preserves each machine's complete configuration (%s)", async label => {
    f = deployFixture(); const env = envs.get(label)!; f.state.work = false;
    const machines = [structuredClone(f.machine), { ...structuredClone(f.machine), id: "m2", config: { ...structuredClone(f.machine.config), env: { OTHER: "value" }, mounts: [{ volume: "data", path: "/data" }] } }];
    const before = structuredClone(machines);
    vi.mocked(f.deps.fly.listMachines).mockResolvedValue(machines);
    vi.mocked(f.deps.fly.getMachine).mockImplementation(async (_token, _app, id) => structuredClone(machines.find(m => m.id === id)!));
    const result = await start(env);
    await terminal(env, f, "succeeded");
    expect(f.deps.fly.updateMachine).toHaveBeenCalledTimes(2);
    for (const machine of before) expect(f.deps.fly.updateMachine).toHaveBeenCalledWith("secret-fly", "test-app", machine.id, { ...machine.config, image: (result as { image: string }).image });
  });
  it("checks every inactive internal-handler/phase pair and shared status in both variants", async () => {
    const fixture = deployFixture();
    const obj = createSelfDeploy(fixture.deps);
    const driver = restate.service({ name: "PhaseDriver", handlers: {
      invoke: async (ctx: restate.Context, input: { key: string; handler: "checkDrain" | "apply" | "verify" }) => {
        const client = ctx.objectClient(obj, input.key);
        const headers = { "self-deploy-id": "matrix" };
        if (input.handler === "verify") await client.verify({ attempt: 1 }, restate.rpc.opts({ headers }));
        else await client[input.handler](restate.rpc.opts({ headers }));
      },
    } });
    const local = await startVariants([obj, driver]);
    try { for (const env of local.values()) {
      for (const current of [null, "draining", "applying", "verifying", "succeeded", "failed", "cancelled"] as const) {
        const key = `matrix-${current}`;
        const record: SelfDeployRecord | null = current === null ? null : { deployId: "matrix", phase: current, target: { repo: "owner/repo", branch: "testing", commit: COMMIT, image: "image", source: "published" }, requestedBy: "owner", startedAt: 1, finishedAt: null, reason: null };
        if (record) await setObjectState(env.adminAPIBaseUrl(), "SelfDeploy", key, "deploy", record);
        for (const handler of ["checkDrain", "apply", "verify"] as const) {
          if ((handler === "checkDrain" && current === "draining") || (handler === "apply" && current === "applying") || (handler === "verify" && current === "verifying")) continue;
          await callService(env.baseUrl(), "PhaseDriver", "invoke", { key, handler });
          expect(await callObject(env.baseUrl(), "SelfDeploy", key, "status", {})).toEqual({ deploy: record, options: { applyFlyToml: false, buildOnFly: false } });
        }
        if (current !== "draining") expect(await callObject(env.baseUrl(), "SelfDeploy", key, "cancel", { requestedBy: "owner" })).toEqual({ cancelled: false, reason: current === "applying" || current === "verifying" ? "too-late" : "no-active-deploy" });
      }
      expect(fixture.deps.fly.listMachines).not.toHaveBeenCalled();
      expect(fixture.deps.onOutcome).not.toHaveBeenCalled();
      expect(fixture.deps.drainProbes).not.toHaveBeenCalled();
    } } finally { await stopAll(local); }
  }, 60_000);
  it("uses the real drain query to exclude only itself while other open work blocks, in both variants", async () => {
    const fixture = deployFixture(); fixture.state.work = false;
    const blocker = restate.service({ name: "DrainBlocker", handlers: { wait: async (ctx: restate.Context) => { await ctx.sleep(60_000); } } });
    const local = await startVariants([createSelfDeploy(fixture.deps), blocker]);
    try { for (const env of local.values()) {
      const uri = `http://127.0.0.1:${env.endpointPort()}`;
      const probeGate = gate("running quiet probe");
      const observations: Array<{ own: string; excluded: number | null; defaultCount: number | null }> = [];
      fixture.deps.drainProbes = vi.fn(own => ({
        oldDeploymentInvocations: async () => {
          await probeGate.wait();
          const excluded = await queryNonCompletedInvocations(fetch, env.adminAPIBaseUrl(), uri, { excludeInvocationId: own });
          const defaultCount = await queryNonCompletedInvocations(fetch, env.adminAPIBaseUrl(), uri);
          observations.push({ own, excluded, defaultCount });
          return excluded;
        }, unresolvedLaunches: async () => 0, unresolvedTerminations: async () => 0, activeOwners: async () => 0,
      }));
      await callService(env.baseUrl(), "DrainBlocker", "wait/send", {});
      const blockers = await eventually(() => queryInvocations(env.adminAPIBaseUrl(), "target_service_name = 'DrainBlocker' AND status != 'completed' AND status != 'scheduled'"), rows => rows.length === 1, { label: "open blocker" });
      await start(env);
      await probeGate.reached();
      // A shared read must complete while the exclusive checkDrain is still running.
      try {
        expect((await read(env))?.phase).toBe("draining");
        const open = await queryInvocations(env.adminAPIBaseUrl(), "target_service_name = 'SelfDeploy' AND status != 'completed' AND status != 'scheduled'");
        expect(open).toHaveLength(1);
        expect(open[0]).toMatchObject({ id: vi.mocked(fixture.deps.drainProbes).mock.calls[0][0], target_handler_name: "checkDrain" });
      } finally { probeGate.release(); }
      await eventually(async () => observations, rows => rows.some(r => r.excluded === 1 && r.defaultCount === 2), { label: "self excluded but blocker counted" });
      expect((await read(env))?.phase).toBe("draining");
      const scheduled = await eventually(() => queryInvocations(env.adminAPIBaseUrl(), "target_service_name = 'SelfDeploy' AND status = 'scheduled'"), rows => rows.length > 0, { label: "scheduled drain" });
      expect(scheduled.every(r => r.target_handler_name === "checkDrain")).toBe(true);
      await eventually(() => queryNonCompletedInvocations(fetch, env.adminAPIBaseUrl(), uri), count => count === 1, { label: "default query still counts blocker" });
      await killInvocation(env.adminAPIBaseUrl(), String(blockers[0].id));
      await terminal(env, fixture, "succeeded");
      // Concurrent shared status reads can also appear in the second query.
      expect(observations.some(r => r.excluded === 0 && r.defaultCount !== null && r.defaultCount >= 1)).toBe(true);
      expect(fixture.deps.drainProbes).toHaveBeenCalledWith(expect.stringMatching(/^inv_/));
    } } finally { await stopAll(local); }
  }, 60_000);
  it.each(VARIANTS)("validates branch and requester (%s)", async label => {
    const env = envs.get(label)!;
    for (const body of [{ branch: "other", requestedBy: "owner" }, { branch: "main", requestedBy: "" }, { branch: "main", requestedBy: "x".repeat(201) }]) {
      await expect(call(env, "start", body)).rejects.toThrow();
    }
  });
  it("times out a blocked drain using injected limits", async () => {
    const fixture = deployFixture(); fixture.deps.limits!.drainTimeoutMs = 0;
    const local = await startVariants([createSelfDeploy(fixture.deps)]);
    try { for (const env of local.values()) {
      await start(env); await terminal(env, fixture, "failed", "drain-timeout");
      expect((await read(env))?.reason).toBe("drain-timeout"); expect(fixture.state.held).toBe(false);
    } } finally { await stopAll(local); }
  }, 60_000);
  it.each(["drain", "accepted update", "accepted built deploy"] as const)("survives endpoint and server restart (%s)", async (point) => {
    const fixture = deployFixture();
    // Hold verification in "verifying" across the restart regardless of CPU load, then flip to COMMIT once observed.
    fixture.state.commit = "old";
    fixture.deps.limits!.verifyInitialMs = 200;
    fixture.deps.limits!.verifyPollMs = 2_000;
    const obj = createSelfDeploy(fixture.deps);
    const env = await startRetryEnabled([obj], { variant: "alwaysReplay" });
    let replacement: Awaited<ReturnType<typeof replaceEndpoint>> | undefined;
    let accepted = false;
    const originalUpdate = fixture.deps.fly.updateMachine;
    if (point === "accepted update") {
      fixture.state.work = false;
      fixture.deps.fly.updateMachine = vi.fn(async (token, app, id, config) => {
        await originalUpdate(token, app, id, config); accepted = true;
        // Never acknowledge the accepted update to the old endpoint.
        await new Promise(() => {});
      });
    }
    if (point === "accepted built deploy") {
      fixture.config.kgSourceRepo = "owner/kg";
      fixture.state.work = false;
      fixture.deps.flyctl = vi.fn(async record => {
        fixture.machine.config.image = record.target.image;
        accepted = true;
        await new Promise(() => {});
      });
    }
    try {
      const result = await start(env);
      if (point === "drain") await phase(env, "draining");
      else await eventually(async () => accepted, Boolean, { label: "accepted update" });
      expect(fixture.state.held).toBe(true);
      replacement = await replaceEndpoint(env, [createSelfDeploy(fixture.deps)]);
      await env.startedRestateServer.restart();
      expect(fixture.state.held).toBe(true);
      fixture.state.work = false;
      expect(await start(env)).toEqual({ ...result, alreadyActive: true });
      await phase(env, "verifying");
      fixture.state.commit = COMMIT;
      if (point === "accepted built deploy") {
        expect(fixture.deps.flyctl).toHaveBeenCalledOnce();
        expect(fixture.deps.fly.updateMachine).not.toHaveBeenCalled();
      } else expect(fixture.deps.fly.updateMachine).toHaveBeenCalledOnce();
      await terminal(env, fixture, "succeeded");
      expect(fixture.state.held).toBe(false);
    } finally { replacement?.close(); await env.stop(); }
  }, 120_000);
});
