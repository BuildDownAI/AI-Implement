import { sendStardogPackage } from "../pipeline/steps/kg-stardog-package.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, truncateSync } from "node:fs";
import { execSync, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import { encodeRunConfig, encodeTrustedRunConfig, decodeRunConfig, buildKgRefreshRunConfig, type KgRefreshRunConfigInput, type RunConfigV1 } from "../run-config.js";
import { buildEnvelopeDispatchInputs, buildKgRefreshGhaDispatchBody } from "../github.js";
import { resolveRunnerImageForDispatch, __clearRepoImageCacheForTests } from "../repo-image.js";
import { makeContext as makeBaseContext, makeExecutor, makeMapping } from "./helpers/builders.js";
import { fakeFetch, type FakeFetch, type Reply, type Routes } from "./helpers/fake-fetch.js";
import { githubFile } from "./helpers/replies/github.js";
import { kgRefreshResultAccepted, progressAccepted } from "./helpers/replies/orchestrator.js";
import { testDir } from "./helpers/test-dir.js";

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});

// Pass-through spy: the step's git calls are real, and a base-mode test can prove
// the shared helper is never reached.
vi.mock("../pipeline/git-run.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../pipeline/git-run.js")>();
  return { ...actual, runGit: vi.fn(actual.runGit) };
});

// Pass-through spy: every test keeps the real refresh unless it overrides the
// implementation for one call.
vi.mock("../runner-token.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../runner-token.js")>();
  return { ...actual, refreshRunnerGithubCredentials: vi.fn(actual.refreshRunnerGithubCredentials) };
});

vi.mock("../pipeline/steps/kg-stardog-package.js", () => ({ sendStardogPackage: vi.fn(async () => {}) }));

// ── Helpers ──────────────────────────────────────────────────────────────────

const baseIssue = {
  id: "issue-kg-1",
  identifier: "AII-493",
  title: "KG refresh",
  description: "Refresh the knowledge-graph snapshot",
};

// ── RunConfigV1 envelope roundtrip ────────────────────────────────────────────

describe("RunConfigV1 kg-refresh fields", () => {
  it("encodes and decodes runnerPhase kg-refresh", () => {
    const encoded = encodeRunConfig({
      v: 1,
      issue: baseIssue,
      runnerPhase: "kg-refresh",
    });
    const decoded = decodeRunConfig(encoded);
    expect(decoded.runnerPhase).toBe("kg-refresh");
  });

  it("encodes and decodes kgSourceRepo", () => {
    const encoded = encodeRunConfig({
      v: 1,
      issue: baseIssue,
      runnerPhase: "kg-refresh",
      kgSourceRepo: "BuildDownAI/knowledge-graph-ai-implement",
    });
    const decoded = decodeRunConfig(encoded);
    expect(decoded.kgSourceRepo).toBe("BuildDownAI/knowledge-graph-ai-implement");
    expect(decoded.runnerPhase).toBe("kg-refresh");
  });

  it("kgSourceRepo survives pickKnownKeys", () => {
    const encoded = encodeRunConfig({
      v: 1,
      issue: baseIssue,
      runnerPhase: "kg-refresh",
      kgSourceRepo: "org/kg-repo",
    });
    const decoded = decodeRunConfig(encoded);
    expect(decoded.kgSourceRepo).toBe("org/kg-repo");
  });

  it("kgSourceRepo is absent when not provided", () => {
    const encoded = encodeRunConfig({ v: 1, issue: baseIssue, runnerPhase: "kg-refresh" });
    const decoded = decodeRunConfig(encoded);
    expect(decoded.kgSourceRepo).toBeUndefined();
  });
});

// ── Envelope dispatch: publication token exclusion for kg-refresh ─────────────

describe("buildEnvelopeDispatchInputs — kg-refresh phase", () => {
  it("sets runnerPhase to kg-refresh inside run_config", () => {
    const inputs = buildEnvelopeDispatchInputs(makeMapping(), baseIssue, {
      retryPolicy: null,
      runnerPhase: "kg-refresh",
      runToken: "run-tok",
    });
    const decoded = decodeRunConfig(inputs.run_config!);
    expect(decoded.runnerPhase).toBe("kg-refresh");
  });

  it("never includes a publication token for kg-refresh", () => {
    const inputs = buildEnvelopeDispatchInputs(makeMapping(), baseIssue, {
      retryPolicy: null,
      runnerPhase: "kg-refresh",
      runToken: "run-tok",
      runPublicationToken: "must-not-leak",
    });
    expect("run_publication_token" in inputs).toBe(false);
  });
});

// ── kg-snapshot-push step ─────────────────────────────────────────────────────

import {
  kgSnapshotPushStep,
  KgSnapshotMissingError,
  KgSnapshotStaleError,
  KgSnapshotTrackerRegressionError,
  KgSnapshotHeldError,
  classifyRefreshAnomaly,
  buildLearningsComment,
  KgSnapshotFileTooLargeError,
} from "../pipeline/steps/kg-snapshot-push.js";
import {
  kgTrackerDataStep,
  KgTrackerDataFetchError,
  readCodeRepoFromSourcesYml,
  readSecondaryReposFromSourcesYml,
  readBaseRepoFromSourcesYml,
  DEFAULT_BASE_REPO,
} from "../pipeline/steps/kg-tracker-data.js";
import { kgIngestStep, KgIngestError, isSignalLine } from "../pipeline/steps/kg-ingest.js";
import { kgScopeReconcileStep } from "../pipeline/steps/kg-scope-reconcile.js";
import { refreshRunnerGithubCredentials } from "../runner-token.js";
import { __resetPublicationCredentialForTests } from "../publication-credential.js";
import { runGit } from "../pipeline/git-run.js";
import { modelProcessEnv } from "../pipeline/process-env.js";
import type { PipelineContextData } from "../pipeline/types.js";

// A kg-refresh run's context as runKgRefresh builds it: the identity of a run with no envelope, the KG repo it
// clones, and GitHub Actions' empty nonce and orchestrator URL.
function makeContext(overrides: Partial<PipelineContextData> = {}) {
  return makeBaseContext({
    jobId: 0,
    issueId: "kg-refresh",
    issueIdentifier: "KG-REFRESH",
    issueTitle: "KG refresh",
    issueDescription: "Refresh the knowledge-graph snapshot",
    nonce: "",
    orchestratorUrl: "",
    workspaceDir: "/workspace",
    implementationPrompt: "",
    githubOwner: "BuildDownAI",
    githubRepo: "knowledge-graph-ai-implement",
    githubToken: "tok",
    branch: "main",
    provider: "anthropic",
    ...overrides,
  });
}

const noopReporter = { report: async () => undefined };

/** GitHub's answers for opening the refresh PR on acme/kg-repo and posting a learnings comment on it. */
function refreshPrApi(prNumber: number): FakeFetch {
  const htmlUrl = `https://github.com/acme/kg-repo/pull/${prNumber}`;
  const routes: Routes = {
    "POST /repos/acme/kg-repo/pulls": { status: 201, json: { number: prNumber, html_url: htmlUrl, state: "open", draft: false } },
  };
  routes[`POST /repos/acme/kg-repo/issues/${prNumber}/comments`] = {
    status: 201,
    json: { id: prNumber * 1000, html_url: `${htmlUrl}#issuecomment-${prNumber * 1000}` },
  };
  return fakeFetch(routes).install();
}

function initGitRepo(dir: string): void {
  execSync("git init", { cwd: dir, stdio: "ignore" });
  execSync("git config user.name bot", { cwd: dir, stdio: "ignore" });
  execSync("git config user.email bot@example.com", { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "README.md"), "# KG\n");
  execSync("git add README.md", { cwd: dir, stdio: "ignore" });
  execSync("git commit -m init", { cwd: dir, stdio: "ignore" });
}

function initBareRepo(dir: string): void {
  execSync("git init --bare", { cwd: dir, stdio: "ignore" });
}

function resolveHead(dir: string): string {
  return execSync("git rev-parse HEAD", { cwd: dir }).toString().trim();
}

describe("kgSnapshotPushStep", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = testDir("kgpush");
    // Undo mounted-workspace env if set
    delete process.env.AI_IMPLEMENT_WORKSPACE_MODE;
  });

  afterEach(() => {
    delete process.env.AI_IMPLEMENT_WORKSPACE_MODE;
  });

  function makeInputs(overrides: Record<string, unknown> = {}) {
    return {
      workspaceDir: tmpDir,
      githubToken: "fake-token",
      defaultBranch: "main",
      clonedRef: resolveHead(tmpDir),
      ...overrides,
    };
  }

  it("fails with KG_SNAPSHOT_MISSING when snapshot/parts/ is absent", async () => {
    initGitRepo(tmpDir);
    const ctx = makeContext();
    await expect(
      kgSnapshotPushStep.run(ctx, makeInputs(), noopReporter),
    ).rejects.toBeInstanceOf(KgSnapshotMissingError);
  });

  it("fails with KG_SNAPSHOT_MISSING when no .nt files exist", async () => {
    initGitRepo(tmpDir);
    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    const ctx = makeContext();
    await expect(
      kgSnapshotPushStep.run(ctx, makeInputs(), noopReporter),
    ).rejects.toBeInstanceOf(KgSnapshotMissingError);
  });

  it("fails with KG_SNAPSHOT_MISSING when embeddings.npz is absent", async () => {
    initGitRepo(tmpDir);
    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "a.nt"), "<s> <p> <o> .\n");
    const ctx = makeContext();
    await expect(
      kgSnapshotPushStep.run(ctx, makeInputs(), noopReporter),
    ).rejects.toBeInstanceOf(KgSnapshotMissingError);
  });

  it("fails with KG_SNAPSHOT_MISSING when stamp file is absent", async () => {
    initGitRepo(tmpDir);
    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "a.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    const ctx = makeContext();
    await expect(
      kgSnapshotPushStep.run(ctx, makeInputs(), noopReporter),
    ).rejects.toBeInstanceOf(KgSnapshotMissingError);
  });

  it("fails with KG_SNAPSHOT_STALE when stamp equals previous stamp", async () => {
    initGitRepo(tmpDir);
    mkdirSync(join(tmpDir, "snapshot"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-01T00:00:00Z");
    execSync("git add snapshot/", { cwd: tmpDir, stdio: "ignore" });
    execSync("git commit -m 'add old stamp'", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);

    // New snapshot with same stamp
    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "a.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-01T00:00:00Z");

    const ctx = makeContext();
    await expect(
      kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter),
    ).rejects.toBeInstanceOf(KgSnapshotStaleError);
  });

  it("fails with KG_SNAPSHOT_STALE when stamp is older than previous", async () => {
    initGitRepo(tmpDir);
    mkdirSync(join(tmpDir, "snapshot"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-01T12:00:00Z");
    execSync("git add snapshot/", { cwd: tmpDir, stdio: "ignore" });
    execSync("git commit -m 'add stamp'", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);

    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "a.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-01T00:00:00Z");

    const ctx = makeContext();
    await expect(
      kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter),
    ).rejects.toBeInstanceOf(KgSnapshotStaleError);
  });

  it("reads the stamp from embeddings.meta.json age_stamp (the ingest's file) and orders against the committed one", async () => {
    initGitRepo(tmpDir);
    mkdirSync(join(tmpDir, "snapshot"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "embeddings.meta.json"), JSON.stringify({ count: 2, age_stamp: "2026-09-07T23:58:54+00:00" }));
    execSync("git add snapshot/", { cwd: tmpDir, stdio: "ignore" });
    execSync("git commit -m 'add meta'", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);

    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "a.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.meta.json"), JSON.stringify({ count: 3, age_stamp: "2026-09-08T19:43:09+00:00" }));

    const ctx = makeContext();
    // No embeddings.stamp at all: the metadata stamp orders the run and it reaches the push.
    await expect(
      kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter),
    ).rejects.toThrow(/git push failed/);
  });

  it("prefers embeddings.meta.json over a stale legacy embeddings.stamp (the file nothing writes any more)", async () => {
    initGitRepo(tmpDir);
    mkdirSync(join(tmpDir, "snapshot"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "embeddings.meta.json"), JSON.stringify({ age_stamp: "2026-09-07T23:58:54+00:00" }));
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-07T00:28:32+00:00");
    execSync("git add snapshot/", { cwd: tmpDir, stdio: "ignore" });
    execSync("git commit -m 'add meta and legacy stamp'", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);

    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "a.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    // The ingest advanced the metadata stamp; the legacy file is untouched and would read as stale.
    writeFileSync(join(tmpDir, "snapshot", "embeddings.meta.json"), JSON.stringify({ age_stamp: "2026-09-08T19:43:09+00:00" }));

    const ctx = makeContext();
    await expect(
      kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter),
    ).rejects.toThrow(/git push failed/);
  });

  it("accepts a new stamp when no previous stamp exists in clonedRef", async () => {
    initGitRepo(tmpDir);
    const clonedRef = resolveHead(tmpDir);

    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "a.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-03T10:00:00Z");

    const ctx = makeContext();
    // Will fail at git push (no real remote) — confirm it reaches that stage
    await expect(
      kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter),
    ).rejects.toThrow(/git push failed/);
  });

  it("fails with KG_SNAPSHOT_STALE when snapshot/ has no changes since clone", async () => {
    initGitRepo(tmpDir);
    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "a.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-03T10:00:00Z");
    execSync("git add snapshot/", { cwd: tmpDir, stdio: "ignore" });
    execSync("git commit -m 'commit snapshot'", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);

    // No changes to snapshot since clonedRef → should fail STALE at "no staged changes"
    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 5 });
    await expect(
      kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter),
    ).rejects.toBeInstanceOf(KgSnapshotStaleError);
  });

  it("includes stats in the commit message when ai-output/kg-stats.json is present", async () => {
    initGitRepo(tmpDir);
    const clonedRef = resolveHead(tmpDir);

    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "a.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-03T10:00:00Z");
    mkdirSync(join(tmpDir, "ai-output"), { recursive: true });
    writeFileSync(
      join(tmpDir, "ai-output", "kg-stats.json"),
      JSON.stringify({ quads: 12345, vectors: 500, docPages: 80, durationSec: 42 }),
    );

    const ctx = makeContext();
    // Reaches git push (no remote) — the commit message is already written at this point
    await expect(
      kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter),
    ).rejects.toThrow(/git push failed/);

    const log = execSync("git log --format=%B -1", { cwd: tmpDir }).toString();
    expect(log).toContain("quads=12345");
    expect(log).toContain("vectors=500");
    expect(log).toContain("docPages=80");
    expect(log).toContain("durationSec=42");
  });

  it("commits without stats when ai-output/kg-stats.json is absent", async () => {
    initGitRepo(tmpDir);
    const clonedRef = resolveHead(tmpDir);

    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "a.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-03T10:00:00Z");

    const ctx = makeContext();
    await expect(
      kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter),
    ).rejects.toThrow(/git push failed/);

    const log = execSync("git log --format=%B -1", { cwd: tmpDir }).toString();
    expect(log).toContain("kg-refresh: update snapshot");
    // No stats line when file is absent
    expect(log).not.toContain("quads=");
  });

  it("returns immediately without pushing in mounted workspace mode", async () => {
    process.env.AI_IMPLEMENT_WORKSPACE_MODE = "mounted";
    initGitRepo(tmpDir);

    const ctx = makeContext();
    const result = await kgSnapshotPushStep.run(ctx, makeInputs(), noopReporter);
    expect(result.snapshotPushed).toBe(false);
    expect(result.commitSha).toBeNull();
  });

  it("fails with KG_SNAPSHOT_MISSING when current stamp has unrecognised format", async () => {
    initGitRepo(tmpDir);
    const clonedRef = resolveHead(tmpDir);

    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "a.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    // Not ISO 8601: date only, no time component
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-03");

    const ctx = makeContext();
    const err = await kgSnapshotPushStep
      .run(ctx, makeInputs({ clonedRef }), noopReporter)
      .catch((e) => e);
    expect(err).toBeInstanceOf(KgSnapshotMissingError);
    expect(err.message).toContain("unrecognised format");
  });

  it("accepts a +00:00 offset stamp with no previous stamp (reaches git push)", async () => {
    initGitRepo(tmpDir);
    const clonedRef = resolveHead(tmpDir);

    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "a.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-03T10:00:00+00:00");

    const ctx = makeContext();
    await expect(
      kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter),
    ).rejects.toThrow(/git push failed/);
  });

  it("fails with KG_SNAPSHOT_STALE when Z and +00:00 stamps represent the same instant (Z previous)", async () => {
    initGitRepo(tmpDir);
    mkdirSync(join(tmpDir, "snapshot"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-01T00:00:00Z");
    execSync("git add snapshot/", { cwd: tmpDir, stdio: "ignore" });
    execSync("git commit -m 'add old stamp'", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);

    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "a.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-01T00:00:00+00:00");

    const ctx = makeContext();
    await expect(
      kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter),
    ).rejects.toBeInstanceOf(KgSnapshotStaleError);
  });

  it("fails with KG_SNAPSHOT_STALE when Z and +00:00 stamps represent the same instant (+00:00 previous)", async () => {
    initGitRepo(tmpDir);
    mkdirSync(join(tmpDir, "snapshot"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-01T00:00:00+00:00");
    execSync("git add snapshot/", { cwd: tmpDir, stdio: "ignore" });
    execSync("git commit -m 'add old stamp'", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);

    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "a.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-01T00:00:00Z");

    const ctx = makeContext();
    await expect(
      kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter),
    ).rejects.toBeInstanceOf(KgSnapshotStaleError);
  });

  it("pushes when a later +00:00 stamp follows an earlier Z stamp", async () => {
    const bareDir = testDir("kgpush-bare-offset");
    initBareRepo(bareDir);

    initGitRepo(tmpDir);
    mkdirSync(join(tmpDir, "snapshot"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-01T00:00:00Z");
    execSync("git add snapshot/", { cwd: tmpDir, stdio: "ignore" });
    execSync("git commit -m 'add old stamp'", { cwd: tmpDir, stdio: "ignore" });

    execSync(`git remote add origin "${bareDir}"`, { cwd: tmpDir, stdio: "ignore" });
    execSync("git push origin HEAD:refs/heads/main", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);

    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "a.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-02T00:00:00+00:00");

    const ctx = makeContext();
    const result = await kgSnapshotPushStep.run(
      ctx,
      makeInputs({ clonedRef, defaultBranch: "main" }),
      noopReporter,
    );
    expect(result.snapshotPushed).toBe(true);
  });

  it("pushes snapshot and returns snapshotPushed=true against a local bare remote", async () => {
    const bareDir = testDir("kgpush-bare");
    initBareRepo(bareDir);

    initGitRepo(tmpDir);
    execSync(`git remote add origin "${bareDir}"`, { cwd: tmpDir, stdio: "ignore" });
    execSync("git push origin HEAD:refs/heads/main", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);

    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "a.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-03T10:00:00Z");

    const ctx = makeContext();
    const result = await kgSnapshotPushStep.run(
      ctx,
      makeInputs({ clonedRef, defaultBranch: "main" }),
      noopReporter,
    );
    expect(result.snapshotPushed).toBe(true);
    expect(typeof result.commitSha).toBe("string");
  });

  it("--force-with-lease rejects a push when the refresh branch already exists on the remote", async () => {
    const bareDir = testDir("kgpush-bare2");
    // A path that does not exist yet, so git clone creates it fresh.
    const otherDir = join(testDir("kgpush-other"), "clone");
    initBareRepo(bareDir);
    // Point HEAD to main so that clones default to the main branch.
    execSync("git symbolic-ref HEAD refs/heads/main", { cwd: bareDir, stdio: "ignore" });

    initGitRepo(tmpDir);
    execSync(`git remote add origin "${bareDir}"`, { cwd: tmpDir, stdio: "ignore" });
    execSync("git push origin HEAD:refs/heads/main", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);

    // Simulate someone else having already pushed this exact stamp's refresh branch —
    // the push's "--force-with-lease=refs/heads/kg-refresh/<stamp>:" expects the ref to
    // be absent, so a concurrent creation must make our push fail the lease check.
    execSync(`git clone "${bareDir}" "${otherDir}"`, { stdio: "ignore" });
    execSync("git config user.name other", { cwd: otherDir, stdio: "ignore" });
    execSync("git config user.email other@example.com", { cwd: otherDir, stdio: "ignore" });
    writeFileSync(join(otherDir, "concurrent.txt"), "concurrent\n");
    execSync("git add concurrent.txt", { cwd: otherDir, stdio: "ignore" });
    execSync("git commit -m concurrent", { cwd: otherDir, stdio: "ignore" });
    // Stamp below is "2026-09-03T10:00:00Z" → compact branch "kg-refresh/20260903T100000Z".
    execSync("git push origin HEAD:refs/heads/kg-refresh/20260903T100000Z", { cwd: otherDir, stdio: "ignore" });

    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "a.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-03T10:00:00Z");

    const ctx = makeContext();
    await expect(
      kgSnapshotPushStep.run(
        ctx,
        makeInputs({ clonedRef, defaultBranch: "main" }),
        noopReporter,
      ),
    ).rejects.toThrow(/git push failed/);
  });

  it("warns but accepts push when previous stamp has unrecognised format", async () => {
    const bareDir = testDir("kgpush-bare3");
    initBareRepo(bareDir);

    initGitRepo(tmpDir);
    // Commit old snapshot with a malformed stamp so the previous-stamp path is exercised.
    mkdirSync(join(tmpDir, "snapshot"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "not-iso-format");
    execSync("git add snapshot/", { cwd: tmpDir, stdio: "ignore" });
    execSync("git commit -m 'old snapshot'", { cwd: tmpDir, stdio: "ignore" });

    execSync(`git remote add origin "${bareDir}"`, { cwd: tmpDir, stdio: "ignore" });
    execSync("git push origin HEAD:refs/heads/main", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);

    // New snapshot with valid stamp and new parts.
    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "a.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-03T10:00:00Z");

    const ctx = makeContext();
    const result = await kgSnapshotPushStep.run(
      ctx,
      makeInputs({ clonedRef, defaultBranch: "main" }),
      noopReporter,
    );
    // Stale check is skipped (warned); push should succeed.
    expect(result.snapshotPushed).toBe(true);
  });
});

// ── kgSnapshotPushStep — tracker regression guard ─────────────────────────────

describe("kgSnapshotPushStep — tracker regression guard", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = testDir("kgpush-guard");
    delete process.env.AI_IMPLEMENT_WORKSPACE_MODE;
  });

  afterEach(() => {
    delete process.env.AI_IMPLEMENT_WORKSPACE_MODE;
  });

  function makeGuardInputs(overrides: Record<string, unknown> = {}) {
    return {
      workspaceDir: tmpDir,
      githubToken: "fake-token",
      defaultBranch: "main",
      clonedRef: resolveHead(tmpDir),
      ...overrides,
    };
  }

  it("throws KgSnapshotTrackerRegressionError in a dry run when tracker not fetched and previous snapshot has issue.nt/comment.nt", async () => {
    initGitRepo(tmpDir);
    // Commit tracker-derived .nt files so the previous ref has tracker parts.
    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "issue.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "parts", "comment.nt"), "<s> <p> <o> .\n");
    // A non-tracker part that vanishes is a hard regression, so the dry run still refuses.
    writeFileSync(join(tmpDir, "snapshot", "parts", "doc.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-01-01T00:00:00Z");
    execSync("git add snapshot/", { cwd: tmpDir, stdio: "ignore" });
    execSync("git commit -m 'snapshot with tracker parts'", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);
    rmSync(join(tmpDir, "snapshot", "parts", "doc.nt"));

    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: false, issueCount: 0 });

    await expect(
      kgSnapshotPushStep.run(ctx, makeGuardInputs({ clonedRef, dryRun: true }), noopReporter),
    ).rejects.toBeInstanceOf(KgSnapshotTrackerRegressionError);
  });

  it("does not throw tracker regression when fetched=false and previous snapshot has only non-tracker .nt files (docs, decisions, etc.)", async () => {
    initGitRepo(tmpDir);
    // Commit only doc-type .nt files — these exist on every snapshot and must not trigger the guard.
    // Use a fresh repo with no snapshot committed so clonedRef has no stamp and the guard
    // is the only check that could throw KgSnapshotTrackerRegressionError.
    const clonedRef = resolveHead(tmpDir);

    // Write non-tracker .nt files in the working tree only (not committed, so the snapshot is "new")
    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "docs.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "parts", "decisions.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-03T10:00:00Z");

    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: false, issueCount: 0 });

    // Guard does not fire (no tracker files in previous snapshot) → falls through to git push failure
    await expect(
      kgSnapshotPushStep.run(ctx, makeGuardInputs({ clonedRef }), noopReporter),
    ).rejects.toThrow(/git push failed/);
  });

  it("does not throw tracker regression when fetched=false but previous snapshot has no .nt files", async () => {
    initGitRepo(tmpDir);
    const clonedRef = resolveHead(tmpDir);

    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: false, issueCount: 0 });

    // Guard skips (no previous .nt files) — falls through to KgSnapshotMissingError
    await expect(
      kgSnapshotPushStep.run(ctx, makeGuardInputs({ clonedRef }), noopReporter),
    ).rejects.toBeInstanceOf(KgSnapshotMissingError);
  });

  it("does not throw tracker regression when fetched=true even if previous snapshot has tracker .nt files", async () => {
    initGitRepo(tmpDir);
    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "issue.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-01-01T00:00:00Z");
    execSync("git add snapshot/", { cwd: tmpDir, stdio: "ignore" });
    execSync("git commit -m 'snapshot with tracker parts'", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);

    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 10 });

    // Guard does not fire; falls through to KgSnapshotStaleError (snapshot unchanged since clone)
    await expect(
      kgSnapshotPushStep.run(ctx, makeGuardInputs({ clonedRef }), noopReporter),
    ).rejects.toBeInstanceOf(KgSnapshotStaleError);
  });

  it("skips tracker regression guard when clonedRef is 'unknown'", async () => {
    initGitRepo(tmpDir);
    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: false, issueCount: 0 });

    // clonedRef=unknown → guard skips → falls through to KgSnapshotMissingError
    await expect(
      kgSnapshotPushStep.run(ctx, makeGuardInputs({ clonedRef: "unknown" }), noopReporter),
    ).rejects.toBeInstanceOf(KgSnapshotMissingError);
  });

  it("treats missing fetched output (empty getOutputs result) as fetched=false", async () => {
    initGitRepo(tmpDir);
    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "issue.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "parts", "doc.nt"), "<s> <p> <o> .\n");
    execSync("git add snapshot/", { cwd: tmpDir, stdio: "ignore" });
    execSync("git commit -m 'snapshot with tracker parts'", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);
    rmSync(join(tmpDir, "snapshot", "parts", "doc.nt"));

    const ctx = makeContext();
    // Intentionally do NOT set kg-tracker-data outputs → getOutputs returns {}

    await expect(
      kgSnapshotPushStep.run(ctx, makeGuardInputs({ clonedRef, dryRun: true }), noopReporter),
    ).rejects.toBeInstanceOf(KgSnapshotTrackerRegressionError);
  });
});

// ── kgSnapshotPushStep — content-based regression guard ──────────────────────

describe("kgSnapshotPushStep — content-based regression guard", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = testDir("kgpush-content");
    delete process.env.AI_IMPLEMENT_WORKSPACE_MODE;
  });

  afterEach(() => {
    delete process.env.AI_IMPLEMENT_WORKSPACE_MODE;
  });

  function makeInputs(overrides: Record<string, unknown> = {}) {
    return {
      workspaceDir: tmpDir,
      githubToken: "fake-token",
      defaultBranch: "main",
      clonedRef: resolveHead(tmpDir),
      ...overrides,
    };
  }

  function makeLines(n: number): string {
    return "<s> <p> <o> .\n".repeat(n);
  }

  function commitPreviousSnapshot(partsContent: Record<string, string>, stamp = "2026-01-01T00:00:00Z"): void {
    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    for (const [name, content] of Object.entries(partsContent)) {
      writeFileSync(join(tmpDir, "snapshot", "parts", name), content);
    }
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), stamp);
    execSync("git add snapshot/", { cwd: tmpDir, stdio: "ignore" });
    execSync("git commit -m 'prev snapshot'", { cwd: tmpDir, stdio: "ignore" });
  }

  function writeWorkingTree(partsContent: Record<string, string>, stamp = "2026-09-03T10:00:00Z"): void {
    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    for (const [name, content] of Object.entries(partsContent)) {
      writeFileSync(join(tmpDir, "snapshot", "parts", name), content);
    }
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), stamp);
  }

  it("refuses when a previous part is missing from the working tree", async () => {
    initGitRepo(tmpDir);
    commitPreviousSnapshot({ "issue.nt": makeLines(100) });
    const clonedRef = resolveHead(tmpDir);

    // Remove issue.nt from the working tree; add an unrelated file
    rmSync(join(tmpDir, "snapshot", "parts", "issue.nt"));
    writeWorkingTree({ "doc.nt": makeLines(50) });

    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 100 });
    const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter).catch((e) => e);
    expect(err).toBeInstanceOf(KgSnapshotTrackerRegressionError);
    expect(err.message).toContain("issue.nt");
    expect(err.message).toContain("missing");
  });

  it("refuses with KgSnapshotTrackerRegressionError when the entire snapshot/parts/ directory is absent and previous snapshot had parts", async () => {
    initGitRepo(tmpDir);
    commitPreviousSnapshot({ "issue.nt": makeLines(100), "doc.nt": makeLines(200) });
    const clonedRef = resolveHead(tmpDir);

    // Simulate total ingest failure: remove the entire parts directory
    rmSync(join(tmpDir, "snapshot", "parts"), { recursive: true, force: true });

    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 100 });
    // Content-based guard runs before section 1's existence check, so KgSnapshotTrackerRegressionError surfaces first
    const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter).catch((e) => e);
    expect(err).toBeInstanceOf(KgSnapshotTrackerRegressionError);
    expect(err.message).toContain("missing");
    expect(err.message).toContain("issue.nt");
  });

  it("refuses when a part shrinks below the 50% threshold", async () => {
    initGitRepo(tmpDir);
    commitPreviousSnapshot({ "doc.nt": makeLines(100) });
    const clonedRef = resolveHead(tmpDir);

    // 49 lines < 50% of 100 → general threshold fires
    writeFileSync(join(tmpDir, "snapshot", "parts", "doc.nt"), makeLines(49));

    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 500 });
    const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef, dryRun: true }), noopReporter).catch((e) => e);
    expect(err).toBeInstanceOf(KgSnapshotTrackerRegressionError);
    expect(err.message).toContain("doc.nt");
  });

  it("refuses when issue.nt shrinks by any amount and issueCount > 0 (above 50% floor)", async () => {
    initGitRepo(tmpDir);
    commitPreviousSnapshot({ "issue.nt": makeLines(100) });
    const clonedRef = resolveHead(tmpDir);

    // 99 lines — above the 50% general threshold, but zero-shrink rule applies when issueCount > 0
    writeFileSync(join(tmpDir, "snapshot", "parts", "issue.nt"), makeLines(99));

    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 654 });
    const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef, dryRun: true }), noopReporter).catch((e) => e);
    expect(err).toBeInstanceOf(KgSnapshotTrackerRegressionError);
    expect(err.message).toContain("issue.nt");
  });

  it("refuses when comment.nt shrinks by any amount and issueCount > 0 (above 50% floor)", async () => {
    initGitRepo(tmpDir);
    commitPreviousSnapshot({ "comment.nt": makeLines(100) });
    const clonedRef = resolveHead(tmpDir);

    // 99 lines — above the 50% general threshold, but zero-shrink rule applies to tracker parts when issueCount > 0
    writeFileSync(join(tmpDir, "snapshot", "parts", "comment.nt"), makeLines(99));

    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 654 });
    const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef, dryRun: true }), noopReporter).catch((e) => e);
    expect(err).toBeInstanceOf(KgSnapshotTrackerRegressionError);
    expect(err.message).toContain("comment.nt");
  });

  it("permits doc.nt to shrink above the 50% floor (zero-shrink applies only to tracker parts)", async () => {
    initGitRepo(tmpDir);
    commitPreviousSnapshot({ "doc.nt": makeLines(100) });
    const clonedRef = resolveHead(tmpDir);

    // 99 lines — above the 50% general threshold; doc.nt is not a tracker part so zero-shrink does not apply
    writeWorkingTree({ "doc.nt": makeLines(99) });

    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 654 });
    // Guard passes → falls through to git push failure
    await expect(
      kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter),
    ).rejects.toThrow(/git push failed/);
  });

  it("permits issue.nt to shrink when issueCount is 0", async () => {
    initGitRepo(tmpDir);
    commitPreviousSnapshot({ "issue.nt": makeLines(100) });
    const clonedRef = resolveHead(tmpDir);

    // 99 lines — above 50% and zero-shrink does not apply (issueCount=0)
    writeWorkingTree({ "issue.nt": makeLines(99) });

    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 0 });
    // Guard passes → falls through to git push failure
    await expect(
      kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter),
    ).rejects.toThrow(/git push failed/);
  });

  it("passes a healthy snapshot where all parts grow", async () => {
    const bareDir = testDir("kgpush-bare-content");
    initBareRepo(bareDir);
    initGitRepo(tmpDir);
    commitPreviousSnapshot({ "issue.nt": makeLines(100), "doc.nt": makeLines(200) });
    execSync(`git remote add origin "${bareDir}"`, { cwd: tmpDir, stdio: "ignore" });
    execSync("git push origin HEAD:refs/heads/main", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);

    writeWorkingTree({ "issue.nt": makeLines(110), "doc.nt": makeLines(210) });

    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 654 });
    const result = await kgSnapshotPushStep.run(
      ctx,
      makeInputs({ clonedRef, defaultBranch: "main" }),
      noopReporter,
    );
    expect(result.snapshotPushed).toBe(true);
  });

  it("skips the guard when no previous snapshot parts exist (first ever push)", async () => {
    initGitRepo(tmpDir);
    // clonedRef has no snapshot/parts/ at all
    const clonedRef = resolveHead(tmpDir);

    writeWorkingTree({ "issue.nt": makeLines(100) });

    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 100 });
    // Guard skips (no previous parts) → falls through to git push failure
    await expect(
      kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter),
    ).rejects.toThrow(/git push failed/);
  });

  it("skips the guard when clonedRef is 'unknown'", async () => {
    initGitRepo(tmpDir);
    writeWorkingTree({ "issue.nt": makeLines(5) });

    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 100 });
    // Guard skips (clonedRef=unknown) → falls through to git push failure
    await expect(
      kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef: "unknown" }), noopReporter),
    ).rejects.toThrow(/git push failed/);
  });

  it("refuses the incident shape: issue.nt 9534 → 3 lines", async () => {
    initGitRepo(tmpDir);
    commitPreviousSnapshot({ "issue.nt": makeLines(9534) });
    const clonedRef = resolveHead(tmpDir);

    writeFileSync(join(tmpDir, "snapshot", "parts", "issue.nt"), makeLines(3));

    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 654 });
    const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef, dryRun: true }), noopReporter).catch((e) => e);
    expect(err).toBeInstanceOf(KgSnapshotTrackerRegressionError);
    expect(err.message).toContain("issue.nt");
    expect(err.message).toContain("9534");
    expect(err.message).toMatch(/\b3\b/);
  });

  it("reports multiple regressions in a single error", async () => {
    initGitRepo(tmpDir);
    commitPreviousSnapshot({ "issue.nt": makeLines(100), "doc.nt": makeLines(200) });
    const clonedRef = resolveHead(tmpDir);

    // Delete doc.nt; shrink issue.nt to 30 lines (violates both zero-shrink and 50% threshold)
    rmSync(join(tmpDir, "snapshot", "parts", "doc.nt"));
    writeFileSync(join(tmpDir, "snapshot", "parts", "issue.nt"), makeLines(30));

    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 654 });
    const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter).catch((e) => e);
    expect(err).toBeInstanceOf(KgSnapshotTrackerRegressionError);
    expect(err.message).toContain("issue.nt");
    expect(err.message).toContain("doc.nt");
  });

  it("emits a [kg-snapshot-push] parts: log line before throwing on a regression", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      initGitRepo(tmpDir);
      commitPreviousSnapshot({ "issue.nt": makeLines(100), "doc.nt": makeLines(200) });
      const clonedRef = resolveHead(tmpDir);

      // issue.nt at 3 lines → regression; doc.nt grows
      writeFileSync(join(tmpDir, "snapshot", "parts", "issue.nt"), makeLines(3));
      writeFileSync(join(tmpDir, "snapshot", "parts", "doc.nt"), makeLines(210));

      const ctx = makeContext();
      ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 654 });
      const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef, dryRun: true }), noopReporter).catch((e) => e);

      expect(err).toBeInstanceOf(KgSnapshotTrackerRegressionError);
      const logCall = logSpy.mock.calls.find((c) => String(c[0]).includes("[kg-snapshot-push] parts:"));
      expect(logCall).toBeDefined();
      const logMsg = String(logCall![0]);
      expect(logMsg).toContain("issue.nt");
      expect(logMsg).toContain("doc.nt");
      expect(logMsg).toContain("prev=");
      expect(logMsg).toContain("new=");
    } finally {
      logSpy.mockRestore();
    }
  });

  describe("size check and split parts (AII-1498)", () => {
    const MiB = 1024 * 1024;

    function sparse(rel: string, bytes: number): void {
      const full = join(tmpDir, rel);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, "");
      truncateSync(full, bytes);
    }

    it.each([false, true])("refuses a 96 MiB part before any commit (dryRun=%s)", async (dryRun) => {
      initGitRepo(tmpDir);
      const head = resolveHead(tmpDir);
      writeWorkingTree({ "doc.nt": makeLines(5) });
      sparse("snapshot/parts/x.nt", 96 * MiB);
      const err = await kgSnapshotPushStep.run(makeContext(), makeInputs({ clonedRef: head, dryRun }), noopReporter).catch((e) => e);
      expect(err).toBeInstanceOf(KgSnapshotFileTooLargeError);
      expect(err.code).toBe("KG_SNAPSHOT_FILE_TOO_LARGE");
      expect(err.message).toContain("snapshot/parts/x.nt");
      expect(err.message).toContain("96.00 MB");
      expect(resolveHead(tmpDir)).toBe(head);
      expect(execSync("git diff --cached --name-only", { cwd: tmpDir }).toString().trim()).toBe("");
    });

    it("covers embeddings.npz and nested files, and passes exactly 95 MiB", async () => {
      initGitRepo(tmpDir);
      const head = resolveHead(tmpDir);
      sparse("snapshot/embeddings.npz", 96 * MiB);
      sparse("snapshot/sub/deep.bin", 96 * MiB);
      const err = await kgSnapshotPushStep.run(makeContext(), makeInputs({ clonedRef: head }), noopReporter).catch((e) => e);
      expect(err).toBeInstanceOf(KgSnapshotFileTooLargeError);
      expect(err.message).toContain("snapshot/embeddings.npz");
      expect(err.message).toContain("snapshot/sub/deep.bin");

      rmSync(join(tmpDir, "snapshot"), { recursive: true, force: true });
      sparse("snapshot/embeddings.npz", 95 * MiB);
      const err2 = await kgSnapshotPushStep.run(makeContext(), makeInputs({ clonedRef: head }), noopReporter).catch((e) => e);
      expect(err2).not.toBeInstanceOf(KgSnapshotFileTooLargeError);
    });

    it("one file to pieces with the same total is not a regression", async () => {
      initGitRepo(tmpDir);
      commitPreviousSnapshot({ "commit.nt": makeLines(10), "doc.nt": makeLines(5) });
      const clonedRef = resolveHead(tmpDir);
      rmSync(join(tmpDir, "snapshot", "parts", "commit.nt"));
      writeWorkingTree({ "commit.00.nt": makeLines(6), "commit.01.nt": makeLines(4), "doc.nt": makeLines(5) });
      const out = await kgSnapshotPushStep.run(makeContext(), makeInputs({ clonedRef, dryRun: true }), noopReporter);
      const rows = (out as { partTable?: Array<{ part: string; prev: string; new: string }> }).partTable ?? [];
      expect(rows.filter((r) => r.part === "commit.nt")).toEqual([{ part: "commit.nt", prev: "10", new: "10" }]);
    });

    it("pieces to one file; fewer total lines uses the shrink rule on the logical part", async () => {
      initGitRepo(tmpDir);
      commitPreviousSnapshot({ "commit.00.nt": makeLines(6), "commit.01.nt": makeLines(4) });
      const clonedRef = resolveHead(tmpDir);
      rmSync(join(tmpDir, "snapshot", "parts", "commit.00.nt"));
      rmSync(join(tmpDir, "snapshot", "parts", "commit.01.nt"));
      writeWorkingTree({ "commit.nt": makeLines(4) });
      const err = await kgSnapshotPushStep.run(makeContext(), makeInputs({ clonedRef, dryRun: true }), noopReporter).catch((e) => e);
      expect(err).toBeInstanceOf(KgSnapshotTrackerRegressionError);
      expect(err.message).toContain("commit.nt: shrank from 10 to 4");
      expect(err.message).not.toContain("missing");
    });

    it("issue pieces count as issue.nt for the tracker zero-shrink rule", async () => {
      initGitRepo(tmpDir);
      commitPreviousSnapshot({ "issue.nt": makeLines(10) });
      const clonedRef = resolveHead(tmpDir);
      rmSync(join(tmpDir, "snapshot", "parts", "issue.nt"));
      writeWorkingTree({ "issue.00.nt": makeLines(5), "issue.01.nt": makeLines(4) });
      const ctx = makeContext();
      ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 9 });
      const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef, dryRun: true }), noopReporter).catch((e) => e);
      expect(err).toBeInstanceOf(KgSnapshotTrackerRegressionError);
      expect(err.message).toContain("issue.nt: shrank from 10 to 9");
    });
  });
});

describe("kgSnapshotPushStep — soft shrink is held (AII-1253)", () => {
  let tmpDir: string;
  let bareDir: string;
  let unrouted: FakeFetch;

  beforeEach(() => {
    tmpDir = testDir("kgpush-held");
    bareDir = testDir("kgpush-held-bare");
    initBareRepo(bareDir);
    delete process.env.AI_IMPLEMENT_WORKSPACE_MODE;
    unrouted = fakeFetch({}).install();
  });

  afterEach(() => {
    delete process.env.AI_IMPLEMENT_WORKSPACE_MODE;
  });

  function makeLines(n: number): string {
    return "<s> <p> <o> .\n".repeat(n);
  }

  function commitPreviousSnapshot(partsContent: Record<string, string>, stamp = "2026-01-01T00:00:00Z"): void {
    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    for (const [name, content] of Object.entries(partsContent)) {
      writeFileSync(join(tmpDir, "snapshot", "parts", name), content);
    }
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), stamp);
    execSync("git add snapshot/", { cwd: tmpDir, stdio: "ignore" });
    execSync("git commit -m 'prev snapshot'", { cwd: tmpDir, stdio: "ignore" });
  }

  function writeWorkingTree(partsContent: Record<string, string>, stamp = "2026-09-12T10:00:00Z"): void {
    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    for (const [name, content] of Object.entries(partsContent)) {
      writeFileSync(join(tmpDir, "snapshot", "parts", name), content);
    }
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), stamp);
  }

  function redirectGithubRemote(): void {
    execSync(
      `git config url."${bareDir}".insteadOf "https://x-access-token:fake-token@github.com/acme/kg-repo.git"`,
      { cwd: tmpDir, stdio: "ignore" },
    );
  }

  function makeInputs(overrides: Record<string, unknown> = {}) {
    return {
      workspaceDir: tmpDir,
      githubToken: "fake-token",
      defaultBranch: "main",
      clonedRef: resolveHead(tmpDir),
      repoOwner: "acme",
      repoRepo: "kg-repo",
      ...overrides,
    };
  }

  /** One issue per line, each carrying the `trackerTeam` literal the step counts. */
  function teamIssues(team: string, n: number): string {
    return Array.from({ length: n }, (_, i) => `<urn:issue:${team}-${i}> <https://example.com/onto#trackerTeam> "${team}" .\n`).join("");
  }

  /** Write the sources.yml whose tracker keys the lost-team literal check compares against. */
  function writeSourcesYml(...keys: string[]): void {
    writeFileSync(join(tmpDir, "sources.yml"), `trackers:\n${keys.map((k) => `  - team: ${k}\n    kind: linear\n`).join("")}`);
  }

  function setupShrink(parts: Record<string, string>, shrunk: Record<string, string>): string {
    initGitRepo(tmpDir);
    commitPreviousSnapshot(parts);
    execSync(`git remote add origin "${bareDir}"`, { cwd: tmpDir, stdio: "ignore" });
    execSync("git push origin HEAD:refs/heads/main", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);
    redirectGithubRemote();
    writeWorkingTree(shrunk);
    return clonedRef;
  }

  it("a soft-only shrink pushes, opens the PR, then throws KgSnapshotHeldError", async () => {
    const clonedRef = setupShrink({ "comment.nt": makeLines(9995) }, { "comment.nt": makeLines(3793) });
    refreshPrApi(21);

    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 744 });
    const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter).catch((e) => e);
    expect(err).toBeInstanceOf(KgSnapshotHeldError);
    expect(err.code).toBe("KG_SNAPSHOT_HELD");
    expect(err.prNumber).toBe(21);
    expect(err.branchName).toMatch(/^kg-refresh\//);
    expect(err.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(err.partTable).toEqual([{ part: "comment.nt", prev: "9995", new: "3793" }]);
    expect(err.cause).toBe("shrink");
    expect(err.failedTeams).toEqual([]);
    // The branch really reached the remote.
    const refs = execSync("git for-each-ref --format='%(refname)'", { cwd: bareDir }).toString();
    expect(refs).toContain(`refs/heads/${err.branchName}`);
  });

  it("the learnings comment on a held PR says the shrink waits, never that the push was refused", async () => {
    const clonedRef = setupShrink({ "comment.nt": makeLines(9995) }, { "comment.nt": makeLines(3793) });
    const github = refreshPrApi(26);
    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 744 });
    await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter).catch(() => undefined);

    const commentCall = github.calls.find((c) => c.path.endsWith("/issues/26/comments"));
    expect(commentCall).toBeTruthy();
    const commentBody = JSON.parse(commentCall!.body).body as string;
    expect(commentBody).toContain("**Class:** guard-held");
    expect(commentBody).toContain("comment.nt: 9995 → 3793 lines");
    expect(commentBody).toContain("waits for an operator decision");
    expect(commentBody).not.toContain("refusing the push");
  });

  it("a general (non-tracker) 50% shrink is also held", async () => {
    const clonedRef = setupShrink({ "doc.nt": makeLines(100) }, { "doc.nt": makeLines(10) });
    refreshPrApi(22);
    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 5 });
    const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter).catch((e) => e);
    expect(err).toBeInstanceOf(KgSnapshotHeldError);
    expect(err.prNumber).toBe(22);
  });

  it("the held PR body states the verdict and carries no Baseline section or accepted marker", async () => {
    const clonedRef = setupShrink({ "comment.nt": makeLines(9995) }, { "comment.nt": makeLines(3793) });
    const github = refreshPrApi(25);
    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 744 });
    await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter).catch(() => undefined);

    const prCall = github.calls.find((c) => c.path.endsWith("/pulls"));
    expect(prCall).toBeTruthy();
    const body = JSON.parse(prCall!.body);
    expect(body.body).toContain("Guard verdict:** held — a shrink waits for an operator decision");
    expect(body.body).not.toContain("### Baseline");
    expect(body.body).not.toContain("← accepted");
  });

  it("a missing part is a hard refusal: no push, no PR", async () => {
    initGitRepo(tmpDir);
    commitPreviousSnapshot({ "issue.nt": makeLines(100) });
    const clonedRef = resolveHead(tmpDir);
    rmSync(join(tmpDir, "snapshot", "parts", "issue.nt"));
    writeWorkingTree({ "doc.nt": makeLines(50) });

    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 100 });
    const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter).catch((e) => e);
    expect(err).toBeInstanceOf(KgSnapshotTrackerRegressionError);
    expect(err.message).toContain("missing");
    expect(unrouted.calls).toEqual([]);
  });

  it("a missing part alongside a soft shrink is still a hard refusal", async () => {
    initGitRepo(tmpDir);
    commitPreviousSnapshot({ "a.nt": makeLines(100), "b.nt": makeLines(100) });
    const clonedRef = resolveHead(tmpDir);
    rmSync(join(tmpDir, "snapshot", "parts", "b.nt"));
    writeWorkingTree({ "a.nt": makeLines(10) });

    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 1 });
    const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter).catch((e) => e);
    expect(err).toBeInstanceOf(KgSnapshotTrackerRegressionError);
    expect(unrouted.calls).toEqual([]);
  });

  it("tracker data missing (fetched=false) pushes, opens the PR with a warning naming the failed teams, and holds", async () => {
    const clonedRef = setupShrink(
      { "issue.nt": teamIssues("X", 100), "comment.nt": makeLines(50) },
      { "issue.nt": teamIssues("X", 100), "comment.nt": makeLines(50) },
    );
    const github = refreshPrApi(31);
    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: false, failedTeams: ["X"], issueCount: 0 });
    const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter).catch((e) => e);
    expect(err).toBeInstanceOf(KgSnapshotHeldError);
    expect(err.cause).toBe("tracker-missing");
    expect(err.failedTeams).toEqual(["X"]);
    expect(err.acceptBlocked).toBe(true);
    expect(err.lostTeams).toEqual([{ team: "X", servedIssues: 100 }]);
    expect(err.prNumber).toBe(31);
    expect(err.partTable).toEqual(expect.arrayContaining([
      { part: "comment.nt", prev: "50", new: "50" },
      { part: "issue.nt", prev: "100", new: "100" },
    ]));
    const prCall = github.calls.find((c) => c.path.endsWith("/pulls"));
    const prBody = (JSON.parse(prCall!.body) as { body: string }).body;
    expect(prBody.split("\n")[0]).toContain("X");
    expect(prBody.split("\n")[0]).toContain("⚠️");
    expect(prBody).toContain("| comment.nt |");
  });

  it("a tracker part missing from the new tree counts as held when tracker data is missing", async () => {
    const clonedRef = setupShrink(
      { "issue.nt": teamIssues("X", 100), "docs.nt": makeLines(10) },
      { "docs.nt": makeLines(10) },
    );
    rmSync(join(tmpDir, "snapshot", "parts", "issue.nt"));
    refreshPrApi(32);
    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: false, failedTeams: ["X", "Y"], issueCount: 0 });
    const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter).catch((e) => e);
    expect(err).toBeInstanceOf(KgSnapshotHeldError);
    expect(err.cause).toBe("tracker-missing");
    expect(err.partTable).toContainEqual({ part: "issue.nt", prev: "100", new: "missing" });
  });

  it("a missing non-tracker part still refuses when tracker data is missing", async () => {
    const clonedRef = setupShrink(
      { "issue.nt": makeLines(100), "docs.nt": makeLines(10) },
      { "issue.nt": makeLines(100) },
    );
    rmSync(join(tmpDir, "snapshot", "parts", "docs.nt"));
    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: false, failedTeams: ["X"], issueCount: 0 });
    const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter).catch((e) => e);
    expect(err).toBeInstanceOf(KgSnapshotTrackerRegressionError);
    expect(unrouted.calls).toEqual([]);
  });

  it("a missing tracker part is still a hard refusal when fetched=true", async () => {
    const clonedRef = setupShrink(
      { "issue.nt": makeLines(100), "docs.nt": makeLines(10) },
      { "docs.nt": makeLines(10) },
    );
    rmSync(join(tmpDir, "snapshot", "parts", "issue.nt"));
    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 5 });
    const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter).catch((e) => e);
    expect(err).toBeInstanceOf(KgSnapshotTrackerRegressionError);
  });

  it("tracker data missing in a dry run completes with warnings, the part table and sources, and pushes nothing", async () => {
    initGitRepo(tmpDir);
    commitPreviousSnapshot({ "issue.nt": teamIssues("X", 100) });
    const clonedRef = resolveHead(tmpDir);
    writeWorkingTree({ "issue.nt": teamIssues("X", 100) });
    const ctx = makeContext();
    const teamResults = [{ source: "tracker:X", kind: "tracker", status: "failed", reason: "boom", counts: {} }];
    ctx.setOutputs("kg-tracker-data", { fetched: false, failedTeams: ["X"], issueCount: 0, teamResults });
    const result = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef, dryRun: true }), noopReporter);
    expect(result.guardVerdict).toBe("warnings");
    expect(result.snapshotPushed).toBe(false);
    expect(result.partTable).toEqual([{ part: "issue.nt", prev: "100", new: "100" }]);
    expect(result.warnings?.[0]).toContain("X");
    expect(result.sources).toEqual(teamResults);
    expect(unrouted.calls).toEqual([]);
  });

  it("a dry run with a failed team and a missing non-tracker part still refuses", async () => {
    initGitRepo(tmpDir);
    commitPreviousSnapshot({ "issue.nt": teamIssues("X", 10), "doc.nt": makeLines(10) });
    const clonedRef = resolveHead(tmpDir);
    writeWorkingTree({ "issue.nt": teamIssues("X", 10) });
    rmSync(join(tmpDir, "snapshot", "parts", "doc.nt"), { force: true });
    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: false, failedTeams: ["X"], issueCount: 0 });
    const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef, dryRun: true }), noopReporter).catch((e) => e);
    expect(err).toBeInstanceOf(KgSnapshotTrackerRegressionError);
  });

  it("a live run whose failed team has no served issues publishes with a warning naming the team", async () => {
    const clonedRef = setupShrink(
      { "issue.nt": teamIssues("OTHER", 5), "doc.nt": makeLines(10) },
      { "issue.nt": teamIssues("OTHER", 5), "doc.nt": makeLines(10) },
    );
    const github = refreshPrApi(41);
    writeSourcesYml("X", "OTHER");
    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: false, failedTeams: ["X"], issueCount: 0 });
    const result = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter);
    expect(result.snapshotPushed).toBe(true);
    expect(result.prNumber).toBe(41);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings?.[0]).toContain("X");
    const prCall = github.calls.find((c) => c.path.endsWith("/pulls"));
    expect((JSON.parse(prCall!.body) as { body: string }).body).toContain("X");
  });

  it("a zero count with a served literal that is no sources.yml key is unknown: lost, Accept blocked", async () => {
    const clonedRef = setupShrink(
      { "issue.nt": teamIssues("TOP", 5), "doc.nt": makeLines(10) },
      { "issue.nt": teamIssues("TOP", 5), "doc.nt": makeLines(10) },
    );
    refreshPrApi(61);
    writeSourcesYml("topia-mobile", "other");
    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: false, failedTeams: ["topia-mobile"], issueCount: 0 });
    const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter).catch((e) => e);
    expect(err).toBeInstanceOf(KgSnapshotHeldError);
    expect(err.cause).toBe("tracker-missing");
    expect(err.acceptBlocked).toBe(true);
    expect(err.lostTeams).toEqual([{ team: "topia-mobile", servedIssues: -1 }]);
  });

  it("an unreadable sources.yml fails closed: every zero-count team is unknown", async () => {
    const clonedRef = setupShrink(
      { "issue.nt": teamIssues("OTHER", 5), "doc.nt": makeLines(10) },
      { "issue.nt": teamIssues("OTHER", 5), "doc.nt": makeLines(10) },
    );
    refreshPrApi(62);
    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: false, failedTeams: ["X"], issueCount: 0 });
    const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter).catch((e) => e);
    expect(err).toBeInstanceOf(KgSnapshotHeldError);
    expect(err.lostTeams).toEqual([{ team: "X", servedIssues: -1 }]);
  });

  it("fetched=false with previous issue pieces holds as tracker-missing and sums servedIssues across pieces (AII-1498)", async () => {
    const clonedRef = setupShrink(
      { "issue.00.nt": teamIssues("X", 3), "issue.01.nt": teamIssues("X", 4), "doc.nt": makeLines(10) },
      { "issue.00.nt": teamIssues("X", 3), "issue.01.nt": teamIssues("X", 4), "doc.nt": makeLines(10) },
    );
    refreshPrApi(64);
    writeSourcesYml("X");
    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: false, failedTeams: ["X"], issueCount: 0 });
    const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter).catch((e) => e);
    expect(err).toBeInstanceOf(KgSnapshotHeldError);
    expect(err.cause).toBe("tracker-missing");
    expect(err.lostTeams).toEqual([{ team: "X", servedIssues: 7 }]);
  });

  it("an unreadable previous issue piece gives servedIssues -1 (AII-1498)", async () => {
    const clonedRef = setupShrink(
      { "issue.00.nt": teamIssues("X", 3), "issue.01.nt": teamIssues("X", 4), "doc.nt": makeLines(10) },
      { "issue.00.nt": teamIssues("X", 3), "issue.01.nt": teamIssues("X", 4), "doc.nt": makeLines(10) },
    );
    writeWorkingTree({ "issue.00.nt": teamIssues("X", 3), "issue.01.nt": teamIssues("X", 5), "doc.nt": makeLines(10) });
    execSync("git add -A && git commit -q -m interim", { cwd: tmpDir, stdio: "ignore" });
    writeWorkingTree({ "issue.00.nt": teamIssues("X", 3), "issue.01.nt": teamIssues("X", 6), "doc.nt": makeLines(10) });
    refreshPrApi(65);
    const blob = execSync(`git rev-parse ${clonedRef}:snapshot/parts/issue.01.nt`, { cwd: tmpDir }).toString().trim();
    execSync("git repack -a -d -q", { cwd: tmpDir, stdio: "ignore" });
    const packDir = join(tmpDir, ".git", "objects", "pack");
    const stash = testDir("kg-pack");
    execSync(`mv "${packDir}"/* "${stash}"/ && for p in "${stash}"/*.pack; do git unpack-objects -q < "$p"; done`, { cwd: tmpDir, stdio: "ignore" });
    rmSync(join(tmpDir, ".git", "objects", blob.slice(0, 2), blob.slice(2)), { force: true });
    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: false, failedTeams: ["X"], issueCount: 0 });
    const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter).catch((e) => e);
    expect(err).toBeInstanceOf(KgSnapshotHeldError);
    expect(err.cause).toBe("tracker-missing");
    expect(err.lostTeams).toEqual([{ team: "X", servedIssues: -1 }]);
  });

  it("a positive count is unchanged when another served literal is no sources.yml key", async () => {
    const clonedRef = setupShrink(
      { "issue.nt": teamIssues("X", 4) + teamIssues("TOP", 2), "doc.nt": makeLines(10) },
      { "issue.nt": teamIssues("X", 4) + teamIssues("TOP", 2), "doc.nt": makeLines(10) },
    );
    refreshPrApi(63);
    writeSourcesYml("X");
    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: false, failedTeams: ["X"], issueCount: 0 });
    const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter).catch((e) => e);
    expect(err.lostTeams).toEqual([{ team: "X", servedIssues: 4 }]);
  });

  it("a skipped team (in teamResults only) with served issues holds with Accept blocked; the count reads the clone, not the working tree", async () => {
    const clonedRef = setupShrink(
      { "issue.nt": teamIssues("AB", 40) + teamIssues("ABC", 7), "doc.nt": makeLines(10) },
      // The working tree already lost the team's issues; the count must not read it.
      { "issue.nt": teamIssues("ABC", 7), "doc.nt": makeLines(10) },
    );
    refreshPrApi(42);
    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", {
      fetched: true,
      failedTeams: [],
      issueCount: 7,
      teamResults: [
        { source: "tracker:AB", kind: "tracker", status: "skipped", reason: "no mapping", counts: {} },
        { source: "tracker:ABC", kind: "tracker", status: "success", reason: "", counts: { issues: 7 } },
      ],
    });
    const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter).catch((e) => e);
    expect(err).toBeInstanceOf(KgSnapshotHeldError);
    expect(err.cause).toBe("tracker-missing");
    expect(err.acceptBlocked).toBe(true);
    expect(err.lostTeams).toEqual([{ team: "AB", servedIssues: 40 }]);
    expect(err.prNumber).toBe(42);
  });

  it("an unreadable served issue.nt counts the failed team as lost: the live run never publishes", async () => {
    const clonedRef = setupShrink(
      { "issue.nt": teamIssues("X", 100), "doc.nt": makeLines(10) },
      { "issue.nt": teamIssues("OTHER", 5), "doc.nt": makeLines(10) },
    );
    // Make `git show <clonedRef>:snapshot/parts/issue.nt` fail by dropping its blob from the clone.
    // HEAD moves past the clone so its tree no longer references the dropped blob: the later commit and push still work.
    execSync("git add -A && git commit -q -m interim", { cwd: tmpDir, stdio: "ignore" });
    writeWorkingTree({ "issue.nt": teamIssues("OTHER", 6), "doc.nt": makeLines(10) });
    refreshPrApi(54);
    const blob = execSync(`git rev-parse ${clonedRef}:snapshot/parts/issue.nt`, { cwd: tmpDir }).toString().trim();
    execSync("git repack -a -d -q", { cwd: tmpDir, stdio: "ignore" });
    const packDir = join(tmpDir, ".git", "objects", "pack");
    const stash = testDir("kg-pack");
    execSync(`mv "${packDir}"/* "${stash}"/ && for p in "${stash}"/*.pack; do git unpack-objects -q < "$p"; done`, { cwd: tmpDir, stdio: "ignore" });
    rmSync(join(tmpDir, ".git", "objects", blob.slice(0, 2), blob.slice(2)), { force: true });
    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: false, failedTeams: ["X"], issueCount: 0 });
    const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter).catch((e) => e);
    expect(err).toBeInstanceOf(KgSnapshotHeldError);
    expect(err.cause).toBe("tracker-missing");
    expect(err.acceptBlocked).toBe(true);
    expect(err.lostTeams).toEqual([{ team: "X", servedIssues: -1 }]);
    // Held, not published: the PR opened and waits for the gate.
    expect(err.prNumber).toBe(54);
  });

  it("a failed team with no served issues plus an unrelated issue.nt shrink still holds in a live run", async () => {
    const clonedRef = setupShrink(
      { "issue.nt": teamIssues("OTHER", 50), "doc.nt": makeLines(10) },
      { "issue.nt": teamIssues("OTHER", 30), "doc.nt": makeLines(10) },
    );
    refreshPrApi(44);
    writeSourcesYml("X", "OTHER");
    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: false, failedTeams: ["X"], issueCount: 0 });
    const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter).catch((e) => e);
    expect(err).toBeInstanceOf(KgSnapshotHeldError);
    expect(err.cause).toBe("tracker-missing");
    expect(err.acceptBlocked).toBe(false);
    expect(err.lostTeams).toEqual([]);
  });

  it("mixed teams: lostTeams lists only the team with served issues", async () => {
    const clonedRef = setupShrink(
      { "issue.nt": teamIssues("A", 3), "doc.nt": makeLines(10) },
      { "issue.nt": teamIssues("A", 3), "doc.nt": makeLines(10) },
    );
    refreshPrApi(43);
    writeSourcesYml("A", "B");
    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: false, failedTeams: ["A", "B"], issueCount: 0 });
    const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter).catch((e) => e);
    expect(err).toBeInstanceOf(KgSnapshotHeldError);
    expect(err.lostTeams).toEqual([{ team: "A", servedIssues: 3 }]);
    expect(err.acceptBlocked).toBe(true);
  });

  describe("a failed non-tracker source", () => {
    const steadyParts = { "issue.nt": teamIssues("A", 3), "doc.nt": makeLines(10) };
    const sourceRow = (source: string, kind: string, status: string) => ({ source, kind, status, reason: status === "failed" ? "boom" : "", counts: {} });
    const ingestWith = (rows: unknown[]) => {
      const ctx = makeContext();
      ctx.setOutputs("kg-tracker-data", { fetched: true, failedTeams: [], issueCount: 3 });
      ctx.setOutputs("kg-ingest", { sourceResults: rows });
      return ctx;
    };

    it.each([
      ["secondary_repo:x", "secondary_repo"],
      ["code_repo:main", "code_repo"],
      ["self", "self"],
      ["docs_site:d", "docs_site"],
    ])("a live run with %s failed holds with Accept blocked after the PR opens", async (source, kind) => {
      const clonedRef = setupShrink(steadyParts, steadyParts);
      const github = refreshPrApi(51);
      const ctx = ingestWith([sourceRow(source, kind, "failed")]);
      const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter).catch((e) => e);
      expect(err).toBeInstanceOf(KgSnapshotHeldError);
      expect(err.cause).toBe("source-failed");
      expect(err.acceptBlocked).toBe(true);
      expect(err.prNumber).toBe(51);
      expect(err.sources.filter((r: { status: string }) => r.status === "failed").map((r: { source: string }) => r.source)).toEqual([source]);
      const prCall = github.calls.find((c) => c.path.endsWith("/pulls"));
      expect((JSON.parse(prCall!.body) as { body: string }).body).toContain(`⚠️ Source(s) failed: ${source}`);
    });

    it("a dry run completes with warnings naming the source and pushes nothing", async () => {
      const clonedRef = setupShrink(steadyParts, steadyParts);
      const ctx = ingestWith([sourceRow("secondary_repo:x", "secondary_repo", "failed")]);
      const result = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef, dryRun: true }), noopReporter);
      expect(result.guardVerdict).toBe("warnings");
      expect(result.snapshotPushed).toBe(false);
      expect(result.prNumber).toBeNull();
      expect(result.warnings?.[0]).toContain("secondary_repo:x");
      expect(unrouted.calls).toEqual([]);
    });

    it("a skipped secondary repo does not hold", async () => {
      const clonedRef = setupShrink(steadyParts, steadyParts);
      refreshPrApi(52);
      const ctx = ingestWith([sourceRow("secondary_repo:x", "secondary_repo", "skipped")]);
      const result = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter);
      expect(result.snapshotPushed).toBe(true);
      expect(result.prNumber).toBe(52);
    });

    it("a failed source on top of a tracker-missing hold keeps that cause but stays Accept-blocked", async () => {
      const clonedRef = setupShrink(
        { "issue.nt": teamIssues("X", 4) + teamIssues("OTHER", 50), "doc.nt": makeLines(10) },
        { "issue.nt": teamIssues("OTHER", 50), "doc.nt": makeLines(10) },
      );
      refreshPrApi(53);
      const ctx = makeContext();
      ctx.setOutputs("kg-tracker-data", { fetched: false, failedTeams: ["X"], issueCount: 0 });
      ctx.setOutputs("kg-ingest", { sourceResults: [sourceRow("self", "self", "failed")] });
      const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter).catch((e) => e);
      expect(err).toBeInstanceOf(KgSnapshotHeldError);
      expect(err.cause).toBe("tracker-missing");
      expect(err.acceptBlocked).toBe(true);
    });
  });

  it("a dry run with a soft-only shrink refuses with the table and never holds", async () => {
    initGitRepo(tmpDir);
    commitPreviousSnapshot({ "comment.nt": makeLines(9995) });
    const clonedRef = resolveHead(tmpDir);
    writeWorkingTree({ "comment.nt": makeLines(3793) });
    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 744 });
    const err = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef, dryRun: true }), noopReporter).catch((e) => e);
    expect(err).toBeInstanceOf(KgSnapshotTrackerRegressionError);
    expect(err.partTable).toEqual([{ part: "comment.nt", prev: "9995", new: "3793" }]);
    expect(unrouted.calls).toEqual([]);
  });

  it("no regression: pushes and returns normally with a clean verdict body", async () => {
    initGitRepo(tmpDir);
    execSync(`git remote add origin "${bareDir}"`, { cwd: tmpDir, stdio: "ignore" });
    execSync("git push origin HEAD:refs/heads/main", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);
    redirectGithubRemote();
    writeWorkingTree({ "docs.nt": makeLines(1) });
    const github = refreshPrApi(26);

    const ctx = makeContext();
    const result = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter);
    expect(result.snapshotPushed).toBe(true);
    const body = JSON.parse(github.calls[0].body);
    expect(body.body).toContain("**Guard verdict:** clean");
  });

  describe("GitHub token refresh before the push (AII-1384)", () => {
    let github: FakeFetch;

    beforeEach(() => {
      __resetPublicationCredentialForTests();
      vi.stubEnv("RUN_PUBLICATION_TOKEN", undefined);
      // A reset also drops a one-time reply a failed test never used; the spy keeps the real refresh as its implementation.
      vi.mocked(refreshRunnerGithubCredentials).mockReset();
    });

    afterEach(() => {
      __resetPublicationCredentialForTests();
      vi.unstubAllEnvs();
    });

    function setupClean(): string {
      initGitRepo(tmpDir);
      execSync(`git remote add origin "${bareDir}"`, { cwd: tmpDir, stdio: "ignore" });
      execSync("git push origin HEAD:refs/heads/main", { cwd: tmpDir, stdio: "ignore" });
      const clonedRef = resolveHead(tmpDir);
      execSync(
        `git config url."${bareDir}".insteadOf "https://x-access-token:fresh-tok@github.com/acme/kg-repo.git"`,
        { cwd: tmpDir, stdio: "ignore" },
      );
      writeWorkingTree({ "docs.nt": makeLines(1) });
      github = refreshPrApi(30);
      return clonedRef;
    }

    it("GHA mode: passes the publication token, pushes and opens the PR with the refreshed token", async () => {
      vi.stubEnv("RUN_PUBLICATION_TOKEN", "pub-tok");
      vi.mocked(refreshRunnerGithubCredentials).mockResolvedValueOnce("fresh-tok");
      const clonedRef = setupClean();

      const result = await kgSnapshotPushStep.run(
        makeContext(),
        makeInputs({ clonedRef, callbackUrl: "http://localhost:8080/cb" }),
        noopReporter,
      );

      expect(result.snapshotPushed).toBe(true);
      expect(refreshRunnerGithubCredentials).toHaveBeenCalledWith(
        expect.objectContaining({
          currentToken: "fake-token",
          callbackUrl: "http://localhost:8080/cb",
          machineNonce: undefined,
          publicationToken: "pub-tok",
        }),
      );
      // The push only reaches the bare repo through the insteadOf rewrite keyed on fresh-tok.
      const refs = execSync("git for-each-ref --format='%(refname)'", { cwd: bareDir }).toString();
      expect(refs).toContain("refs/heads/kg-refresh/");
      expect(github.calls[0].headers.get("Authorization")).toEqual(expect.stringContaining("fresh-tok"));
    });

    it("Fly mode: forwards the machine nonce and uses the returned token", async () => {
      vi.mocked(refreshRunnerGithubCredentials).mockResolvedValueOnce("fresh-tok");
      const clonedRef = setupClean();

      await kgSnapshotPushStep.run(
        makeContext(),
        makeInputs({ clonedRef, orchestratorUrl: "http://orch", machineNonce: "nonce-1" }),
        noopReporter,
      );

      expect(refreshRunnerGithubCredentials).toHaveBeenCalledWith(
        expect.objectContaining({
          orchestratorUrl: "http://orch",
          machineNonce: "nonce-1",
          publicationToken: undefined,
        }),
      );
      expect(github.calls[0].headers.get("Authorization")).toEqual(expect.stringContaining("fresh-tok"));
    });

    it("dry run returns before the refresh and leaves the publication credential unconsumed", async () => {
      vi.stubEnv("RUN_PUBLICATION_TOKEN", "pub-tok");
      initGitRepo(tmpDir);
      const clonedRef = resolveHead(tmpDir);
      writeWorkingTree({ "docs.nt": makeLines(1) });

      await kgSnapshotPushStep.run(makeContext(), makeInputs({ clonedRef, dryRun: true }), noopReporter);

      expect(refreshRunnerGithubCredentials).not.toHaveBeenCalled();
      expect(process.env.RUN_PUBLICATION_TOKEN).toBe("pub-tok");
    });
  });
});

// ── kgTrackerDataStep ─────────────────────────────────────────────────────────

describe("kgTrackerDataStep", () => {
  let tmpDir: string;
  let savedToken: string | undefined;

  beforeEach(() => {
    tmpDir = testDir("kgtracker");
    savedToken = process.env.RUN_PROGRESS_TOKEN;
  });

  afterEach(() => {
    if (savedToken === undefined) delete process.env.RUN_PROGRESS_TOKEN;
    else process.env.RUN_PROGRESS_TOKEN = savedToken;
  });

  function makeTrackerPage(issues: unknown[], hasNextPage: boolean, endCursor: string | null = null) {
    return { issues, pageInfo: { hasNextPage, endCursor } };
  }

  /** The orchestrator's tracker-data route; a list of replies answers one request each. */
  function trackerApi(replies: Reply | Reply[]): FakeFetch {
    return fakeFetch({ "POST /api/runner/kg-tracker-data": replies });
  }

  it("returns { fetched: false } when callbackUrl is absent", async () => {
    process.env.RUN_PROGRESS_TOKEN = "tok";
    const unrouted = fakeFetch({});
    const fetchImpl = unrouted.fetch;
    const result = await kgTrackerDataStep.run(
      makeContext(),
      { callbackUrl: null, workspaceDir: tmpDir, fetchImpl },
      noopReporter,
    );
    expect(result).toEqual({ fetched: false, failedTeams: [], issueCount: 0, teamCounts: [], teamResults: [] });
    expect(unrouted.calls).toHaveLength(0);
  });

  it("returns { fetched: false } when RUN_PROGRESS_TOKEN is absent", async () => {
    delete process.env.RUN_PROGRESS_TOKEN;
    const unrouted = fakeFetch({});
    const fetchImpl = unrouted.fetch;
    const result = await kgTrackerDataStep.run(
      makeContext(),
      { callbackUrl: "http://orch", workspaceDir: tmpDir, fetchImpl },
      noopReporter,
    );
    expect(result).toEqual({ fetched: false, failedTeams: [], issueCount: 0, teamCounts: [], teamResults: [] });
    expect(unrouted.calls).toHaveLength(0);
  });

  it("writes tracker-data.json as a flat JSON array and returns fetched: true", async () => {
    process.env.RUN_PROGRESS_TOKEN = "test-token";
    const issues = [{ id: "1", identifier: "AII-1", title: "T", description: "D", createdAt: "2026-12-01T10:00:00.000Z", state: { name: "S", type: "started" }, comments: [] }];
    const written: Array<[string, string]> = [];
    const result = await kgTrackerDataStep.run(
      makeContext(),
      {
        callbackUrl: "http://orch",
        workspaceDir: tmpDir,
        fetchImpl: trackerApi({ json: makeTrackerPage(issues, false) }).fetch,
        writeFileSyncImpl: (p, d) => written.push([p, d]),
        sourcesYmlReaderImpl: () => ["AII"],
      },
      noopReporter,
    );
    expect(result).toEqual({ fetched: true, failedTeams: [], issueCount: 1, teamCounts: [{ team: "AII", count: 1 }], teamResults: [{ source: "tracker:AII", kind: "tracker", status: "success", reason: "", counts: { issues: 1 } }] });
    expect(written).toHaveLength(1);
    expect(written[0][0]).toBe(join(tmpDir, "tracker-data.json"));
    expect(JSON.parse(written[0][1])).toEqual(issues);
  });

  it("paginates and concatenates issues across multiple pages for a single team", async () => {
    process.env.RUN_PROGRESS_TOKEN = "test-token";
    const page1Issues = [{ id: "1" }];
    const page2Issues = [{ id: "2" }];
    const tracker = trackerApi([
      { json: makeTrackerPage(page1Issues, true, "cursor1") },
      { json: makeTrackerPage(page2Issues, false) },
    ]);
    const written: Array<[string, string]> = [];
    const result = await kgTrackerDataStep.run(
      makeContext(),
      {
        callbackUrl: "http://orch",
        workspaceDir: tmpDir,
        fetchImpl: tracker.fetch,
        writeFileSyncImpl: (p, d) => written.push([p, d]),
        sourcesYmlReaderImpl: () => ["AII"],
      },
      noopReporter,
    );
    expect(result).toEqual({ fetched: true, failedTeams: [], issueCount: 2, teamCounts: [{ team: "AII", count: 2 }], teamResults: [{ source: "tracker:AII", kind: "tracker", status: "success", reason: "", counts: { issues: 2 } }] });
    const fetchCalls = tracker.calls.map((c) => JSON.parse(c.body) as { cursor?: string; teamKey?: string });
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls[0].cursor).toBeUndefined();
    expect(fetchCalls[0].teamKey).toBe("AII");
    expect(fetchCalls[1].cursor).toBe("cursor1");
    expect(fetchCalls[1].teamKey).toBe("AII");
    expect(JSON.parse(written[0][1])).toEqual([...page1Issues, ...page2Issues]);
  });

  it("records a team answering non-2xx as failed and returns fetched: false", async () => {
    process.env.RUN_PROGRESS_TOKEN = "test-token";
    const result = await kgTrackerDataStep.run(
      makeContext(),
      {
        callbackUrl: "http://orch",
        workspaceDir: tmpDir,
        fetchImpl: trackerApi({ status: 502 }).fetch,
        writeFileSyncImpl: () => {},
        sourcesYmlReaderImpl: () => ["AII"],
      },
      noopReporter,
    );
    expect(result).toEqual({ fetched: false, failedTeams: ["AII"], issueCount: 0, teamCounts: [] , teamResults: [{ source: "tracker:AII", kind: "tracker", status: "failed", reason: "502", counts: {} }] });
  });

  it("continues past a 503 team and writes the issues of the teams that succeeded", async () => {
    process.env.RUN_PROGRESS_TOKEN = "test-token";
    const fetchImpl = trackerApi(({ body }) => {
      const { teamKey } = JSON.parse(body) as { teamKey?: string };
      if (teamKey === "BAD") return { status: 503, json: { error: "tracker-unavailable" } };
      return { json: makeTrackerPage([{ id: "a" }, { id: "b" }], false) };
    }).fetch;
    const written: Array<[string, string]> = [];
    const result = await kgTrackerDataStep.run(
      makeContext(),
      {
        callbackUrl: "http://orch",
        workspaceDir: tmpDir,
        fetchImpl,
        writeFileSyncImpl: (p, d) => written.push([p, d]),
        sourcesYmlReaderImpl: () => ["BAD", "AII"],
      },
      noopReporter,
    );
    expect(result).toEqual({ fetched: false, failedTeams: ["BAD"], issueCount: 2, teamCounts: [{ team: "AII", count: 2 }] , teamResults: [{ source: "tracker:BAD", kind: "tracker", status: "failed", reason: "503", counts: {} }, { source: "tracker:AII", kind: "tracker", status: "success", reason: "", counts: { issues: 2 } }] });
    expect(JSON.parse(written[0][1])).toEqual([{ id: "a" }, { id: "b" }]);
  });

  it("reports one per-source result per team: success with counts, skipped (no mapping), failed (status)", async () => {
    process.env.RUN_PROGRESS_TOKEN = "test-token";
    const fetchImpl = trackerApi(({ body }) => {
      const { teamKey } = JSON.parse(body) as { teamKey?: string };
      if (teamKey === "GHOST") return { status: 404, json: { error: "unmapped-team" } };
      if (teamKey === "BAD") return { status: 503, json: { error: "tracker-unavailable" } };
      return { json: makeTrackerPage(Array.from({ length: 12 }, (_, i) => ({ id: `i${i}` })), false) };
    }).fetch;
    const result = await kgTrackerDataStep.run(
      makeContext(),
      { callbackUrl: "http://orch", workspaceDir: tmpDir, fetchImpl, writeFileSyncImpl: () => {}, sourcesYmlReaderImpl: () => ["AII", "GHOST", "BAD"] },
      noopReporter,
    );
    expect(result.teamResults).toEqual([
      { source: "tracker:AII", kind: "tracker", status: "success", reason: "", counts: { issues: 12 } },
      { source: "tracker:GHOST", kind: "tracker", status: "skipped", reason: "no mapping", counts: {} },
      { source: "tracker:BAD", kind: "tracker", status: "failed", reason: "503", counts: {} },
    ]);
  });

  it("skips a 404 team without counting it as failed, and keeps fetched true", async () => {
    process.env.RUN_PROGRESS_TOKEN = "test-token";
    const fetchImpl = trackerApi(({ body }) => {
      const { teamKey } = JSON.parse(body) as { teamKey?: string };
      if (teamKey === "GHOST") return { status: 404, json: { error: "unmapped-team" } };
      return { json: makeTrackerPage([{ id: "a" }], false) };
    }).fetch;
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const written: Array<[string, string]> = [];
    try {
      const result = await kgTrackerDataStep.run(
        makeContext(),
        {
          callbackUrl: "http://orch",
          workspaceDir: tmpDir,
          fetchImpl,
          writeFileSyncImpl: (p, d) => written.push([p, d]),
          sourcesYmlReaderImpl: () => ["GHOST", "AII"],
        },
        noopReporter,
      );
      expect(result).toEqual({ fetched: true, failedTeams: [], issueCount: 1, teamCounts: [{ team: "AII", count: 1 }], teamResults: [{ source: "tracker:GHOST", kind: "tracker", status: "skipped", reason: "no mapping", counts: {} }, { source: "tracker:AII", kind: "tracker", status: "success", reason: "", counts: { issues: 1 } }] });
      expect(JSON.parse(written[0][1])).toEqual([{ id: "a" }]);
      expect(logSpy).toHaveBeenCalledWith("[kg-tracker-data] team GHOST: skipped (no orchestrator mapping)");
    } finally {
      logSpy.mockRestore();
    }
  });

  it.each([401, 403])("throws KgTrackerDataFetchError on a %i answer and writes nothing", async (status) => {
    process.env.RUN_PROGRESS_TOKEN = "test-token";
    const written: Array<[string, string]> = [];
    await expect(
      kgTrackerDataStep.run(
        makeContext(),
        {
          callbackUrl: "http://orch",
          workspaceDir: tmpDir,
          fetchImpl: trackerApi({ status, json: { error: "Unauthorized" } }).fetch,
          writeFileSyncImpl: (p, d) => written.push([p, d]),
          sourcesYmlReaderImpl: () => ["AII"],
        },
        noopReporter,
      ),
    ).rejects.toMatchObject({ code: "KG_TRACKER_DATA_FETCH_FAILED" });
    expect(written).toEqual([]);
  });

  it("records a 500 team as failed", async () => {
    process.env.RUN_PROGRESS_TOKEN = "test-token";
    const result = await kgTrackerDataStep.run(
      makeContext(),
      {
        callbackUrl: "http://orch",
        workspaceDir: tmpDir,
        fetchImpl: trackerApi({ status: 500, json: { error: "Internal server error" } }).fetch,
        writeFileSyncImpl: () => {},
        sourcesYmlReaderImpl: () => ["AII"],
      },
      noopReporter,
    );
    expect(result.fetched).toBe(false);
    expect(result.failedTeams).toEqual(["AII"]);
  });

  it("throws KgTrackerDataFetchError when an OK response has a malformed body", async () => {
    process.env.RUN_PROGRESS_TOKEN = "test-token";
    await expect(
      kgTrackerDataStep.run(
        makeContext(),
        {
          callbackUrl: "http://orch",
          workspaceDir: tmpDir,
          fetchImpl: trackerApi({ json: { nope: true } }).fetch,
          writeFileSyncImpl: () => {},
          sourcesYmlReaderImpl: () => ["AII"],
        },
        noopReporter,
      ),
    ).rejects.toBeInstanceOf(KgTrackerDataFetchError);
  });

  it("records a team whose fetch rejects as failed (network error)", async () => {
    process.env.RUN_PROGRESS_TOKEN = "test-token";
    const fetchImpl = trackerApi(() => { throw new Error("network error"); }).fetch;
    const result = await kgTrackerDataStep.run(
      makeContext(),
      { callbackUrl: "http://orch", workspaceDir: tmpDir, fetchImpl, writeFileSyncImpl: () => {}, sourcesYmlReaderImpl: () => ["AII"] },
      noopReporter,
    );
    expect(result.fetched).toBe(false);
    expect(result.failedTeams).toEqual(["AII"]);
  });

  it("sends Authorization: Bearer <token> and teamKey on each request", async () => {
    process.env.RUN_PROGRESS_TOKEN = "my-secret-token";
    const tracker = trackerApi({ json: makeTrackerPage([{ id: "1" }], false) });
    await kgTrackerDataStep.run(
      makeContext(),
      {
        callbackUrl: "http://orch",
        workspaceDir: tmpDir,
        fetchImpl: tracker.fetch,
        writeFileSyncImpl: () => {},
        sourcesYmlReaderImpl: () => ["AII"],
      },
      noopReporter,
    );
    expect(tracker.calls).toHaveLength(1);
    expect(tracker.calls[0].url.href).toBe("http://orch/api/runner/kg-tracker-data");
    expect(tracker.calls[0].headers.get("authorization")).toBe("Bearer my-secret-token");
    expect(tracker.calls.map((c) => (JSON.parse(c.body) as { teamKey?: string }).teamKey)).toEqual(["AII"]);
  });

  it("iterates over multiple teams from sources.yml and combines results", async () => {
    process.env.RUN_PROGRESS_TOKEN = "test-token";
    const aiiIssues = [{ id: "aii-1" }];
    const bdsIssues = [{ id: "bds-1" }, { id: "bds-2" }];
    const tracker = trackerApi(({ body }) => {
      const { teamKey } = JSON.parse(body) as { teamKey?: string };
      return { json: makeTrackerPage(teamKey === "AII" ? aiiIssues : bdsIssues, false) };
    });
    const written: Array<[string, string]> = [];
    const result = await kgTrackerDataStep.run(
      makeContext(),
      {
        callbackUrl: "http://orch",
        workspaceDir: tmpDir,
        fetchImpl: tracker.fetch,
        writeFileSyncImpl: (p, d) => written.push([p, d]),
        sourcesYmlReaderImpl: () => ["AII", "BDS"],
      },
      noopReporter,
    );
    expect(result).toEqual({ fetched: true, failedTeams: [], issueCount: 3, teamCounts: [{ team: "AII", count: 1 }, { team: "BDS", count: 2 }], teamResults: [{ source: "tracker:AII", kind: "tracker", status: "success", reason: "", counts: { issues: 1 } }, { source: "tracker:BDS", kind: "tracker", status: "success", reason: "", counts: { issues: 2 } }] });
    const requestBodies = tracker.calls.map((c) => JSON.parse(c.body) as { teamKey?: string; cursor?: string });
    expect(requestBodies).toHaveLength(2);
    expect(requestBodies[0].teamKey).toBe("AII");
    expect(requestBodies[1].teamKey).toBe("BDS");
    expect(JSON.parse(written[0][1])).toEqual([...aiiIssues, ...bdsIssues]);
  });

  it("treats a team answering OK with zero issues as valid data, not a failure", async () => {
    process.env.RUN_PROGRESS_TOKEN = "test-token";
    const fetchImpl = trackerApi(({ body }) => {
      const { teamKey } = JSON.parse(body) as { teamKey?: string };
      return { json: makeTrackerPage(teamKey === "AII" ? [{ id: "aii-1" }, { id: "aii-2" }] : [], false) };
    }).fetch;
    const result = await kgTrackerDataStep.run(
      makeContext(),
      {
        callbackUrl: "http://orch",
        workspaceDir: tmpDir,
        fetchImpl,
        writeFileSyncImpl: () => {},
        sourcesYmlReaderImpl: () => ["AII", "BDS"],
      },
      noopReporter,
    );
    expect(result).toEqual({
      fetched: true,
      failedTeams: [],
      issueCount: 2,
      teamCounts: [{ team: "AII", count: 2 }, { team: "BDS", count: 0 }],
      teamResults: [
        { source: "tracker:AII", kind: "tracker", status: "success", reason: "", counts: { issues: 2 } },
        { source: "tracker:BDS", kind: "tracker", status: "success", reason: "", counts: { issues: 0 } },
      ],
    });
  });

  it("returns { fetched: false } when sources.yml is absent or has no teams", async () => {
    process.env.RUN_PROGRESS_TOKEN = "test-token";
    const unrouted = fakeFetch({});
    const fetchImpl = unrouted.fetch;
    const result = await kgTrackerDataStep.run(
      makeContext(),
      {
        callbackUrl: "http://orch",
        workspaceDir: tmpDir,
        fetchImpl,
        sourcesYmlReaderImpl: () => [],
      },
      noopReporter,
    );
    expect(result).toEqual({ fetched: false, failedTeams: [], issueCount: 0, teamCounts: [], teamResults: [{ source: "tracker", kind: "tracker", status: "skipped", reason: "no trackers in sources.yml", counts: {} }] });
    expect(unrouted.calls).toHaveLength(0);
  });

  // ── sources.yml parsing (real file shapes) ─────────────────────────────────

  const REAL_SOURCES_YML = `\
trackers:
  - kind: linear
    team: AII                           # AI-Implement  (PRIMARY — bound to code_repo)
    tier: primary
  - kind: linear
    team: BDS                           # BuildDown Skills  (SECONDARY)
    tier: secondary
`;

  function makeEmptyPageFetch(): { fetchImpl: typeof fetch; requestBodies: Array<Record<string, string>> } {
    const requestBodies: Array<Record<string, string>> = [];
    const tracker = trackerApi(({ body }) => {
      requestBodies.push(JSON.parse(body) as Record<string, string>);
      return { json: makeTrackerPage([{ id: "i1" }], false) };
    });
    return { fetchImpl: tracker.fetch, requestBodies };
  }

  it("parses the real multi-block sources.yml format and fetches AII and BDS", async () => {
    process.env.RUN_PROGRESS_TOKEN = "test-token";
    writeFileSync(join(tmpDir, "sources.yml"), REAL_SOURCES_YML);
    const { fetchImpl, requestBodies } = makeEmptyPageFetch();
    const result = await kgTrackerDataStep.run(
      makeContext(),
      { callbackUrl: "http://orch", workspaceDir: tmpDir, fetchImpl, writeFileSyncImpl: () => {} },
      noopReporter,
    );
    expect(result.fetched).toBe(true);
    expect(requestBodies.map((b) => b.teamKey)).toEqual(["AII", "BDS"]);
  });

  it("parses the inline `- team:` format", async () => {
    process.env.RUN_PROGRESS_TOKEN = "test-token";
    writeFileSync(join(tmpDir, "sources.yml"), "trackers:\n  - team: AII\n  - team: BDS\n");
    const { fetchImpl, requestBodies } = makeEmptyPageFetch();
    await kgTrackerDataStep.run(
      makeContext(),
      { callbackUrl: "http://orch", workspaceDir: tmpDir, fetchImpl, writeFileSyncImpl: () => {} },
      noopReporter,
    );
    expect(requestBodies.map((b) => b.teamKey)).toEqual(["AII", "BDS"]);
  });

  it("extracts team name without trailing comment", async () => {
    process.env.RUN_PROGRESS_TOKEN = "test-token";
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "trackers:\n  - kind: linear\n    team: XYZ                           # some comment\n",
    );
    const { fetchImpl, requestBodies } = makeEmptyPageFetch();
    await kgTrackerDataStep.run(
      makeContext(),
      { callbackUrl: "http://orch", workspaceDir: tmpDir, fetchImpl, writeFileSyncImpl: () => {} },
      noopReporter,
    );
    expect(requestBodies.map((b) => b.teamKey)).toEqual(["XYZ"]);
  });

  it("returns { fetched: false } when sources.yml file is absent (no file written)", async () => {
    process.env.RUN_PROGRESS_TOKEN = "test-token";
    // tmpDir has no sources.yml — existsSync returns false
    const unrouted = fakeFetch({});
    const fetchImpl = unrouted.fetch;
    const result = await kgTrackerDataStep.run(
      makeContext(),
      { callbackUrl: "http://orch", workspaceDir: tmpDir, fetchImpl },
      noopReporter,
    );
    expect(result).toEqual({ fetched: false, failedTeams: [], issueCount: 0, teamCounts: [], teamResults: [{ source: "tracker", kind: "tracker", status: "skipped", reason: "no trackers in sources.yml", counts: {} }] });
    expect(unrouted.calls).toHaveLength(0);
  });

  it("falls back to regex when YAML is unparseable but an indented team: line is present", async () => {
    process.env.RUN_PROGRESS_TOKEN = "test-token";
    // Leading `[broken` makes the YAML parser throw; the fallback regex finds `team: AII`
    writeFileSync(join(tmpDir, "sources.yml"), "[broken\n  team: AII\n");
    const { fetchImpl, requestBodies } = makeEmptyPageFetch();
    const result = await kgTrackerDataStep.run(
      makeContext(),
      { callbackUrl: "http://orch", workspaceDir: tmpDir, fetchImpl, writeFileSyncImpl: () => {} },
      noopReporter,
    );
    expect(result.fetched).toBe(true);
    expect(requestBodies.map((b) => b.teamKey)).toEqual(["AII"]);
  });

  it("returns { fetched: false } when trackers block has no team keys", async () => {
    process.env.RUN_PROGRESS_TOKEN = "test-token";
    writeFileSync(join(tmpDir, "sources.yml"), "trackers:\n  - kind: linear\n    tier: primary\n");
    const unrouted = fakeFetch({});
    const fetchImpl = unrouted.fetch;
    const result = await kgTrackerDataStep.run(
      makeContext(),
      { callbackUrl: "http://orch", workspaceDir: tmpDir, fetchImpl },
      noopReporter,
    );
    expect(result).toEqual({ fetched: false, failedTeams: [], issueCount: 0, teamCounts: [], teamResults: [{ source: "tracker", kind: "tracker", status: "skipped", reason: "no trackers in sources.yml", counts: {} }] });
    expect(unrouted.calls).toHaveLength(0);
  });

  it("logs the team list after parsing sources.yml", async () => {
    process.env.RUN_PROGRESS_TOKEN = "test-token";
    writeFileSync(join(tmpDir, "sources.yml"), REAL_SOURCES_YML);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await kgTrackerDataStep.run(
        makeContext(),
        { callbackUrl: "http://orch", workspaceDir: tmpDir, fetchImpl: makeEmptyPageFetch().fetchImpl, writeFileSyncImpl: () => {} },
        noopReporter,
      );
      expect(logSpy).toHaveBeenCalledWith("[kg-tracker-data] teams from sources.yml: AII, BDS");
    } finally {
      logSpy.mockRestore();
    }
  });
});

// ── AII-458 regression: RUN_PROGRESS_TOKEN must not reach the model process ───

describe("AII-458 regression: RUN_PROGRESS_TOKEN stripped from model env", () => {
  it("modelProcessEnv strips RUN_PROGRESS_TOKEN even when present in process.env", () => {
    const saved = process.env.RUN_PROGRESS_TOKEN;
    process.env.RUN_PROGRESS_TOKEN = "must-not-leak";
    try {
      const env = modelProcessEnv(false);
      expect("RUN_PROGRESS_TOKEN" in env).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.RUN_PROGRESS_TOKEN;
      else process.env.RUN_PROGRESS_TOKEN = saved;
    }
  });
});

// ── kgScopeReconcileStep ───────────────────────────────────────────────────

describe("kgScopeReconcileStep", () => {
  let tmpDir: string;
  let savedToken: string | undefined;

  beforeEach(() => {
    tmpDir = testDir("kgscope");
    savedToken = process.env.RUN_PROGRESS_TOKEN;
    process.env.RUN_PROGRESS_TOKEN = "tok";
  });

  afterEach(() => {
    if (savedToken === undefined) delete process.env.RUN_PROGRESS_TOKEN;
    else process.env.RUN_PROGRESS_TOKEN = savedToken;
  });

  type ScopeMapping = { teamKey: string; repo: string; defaultBranch: string; ticketingProvider: string };

  /** The orchestrator's kg-scope route answering with its mapping set, one entry per mapping key. */
  function makeMappingFetch(mappings: ScopeMapping[]): typeof fetch {
    return fakeFetch({ "POST /api/runner/kg-scope": { json: mappings } }).fetch;
  }

  function writeSources(content: string): void {
    writeFileSync(join(tmpDir, "sources.yml"), content);
  }

  function readSources(): string {
    return readFileSync(join(tmpDir, "sources.yml"), "utf-8");
  }

  it("returns zero outputs and skips the fetch when callbackUrl is absent", async () => {
    const unrouted = fakeFetch({});
    const fetchImpl = unrouted.fetch;
    const result = await kgScopeReconcileStep.run(
      makeContext(),
      { callbackUrl: null, workspaceDir: tmpDir, fetchImpl },
      noopReporter,
    );
    expect(result).toEqual({ addedRepos: 0, addedTeams: 0, addedRepoSlugs: [], addedTeamNames: [], mappedProjectCount: 0 });
    expect(unrouted.calls).toHaveLength(0);
  });

  it("never adds the KG repo itself as a secondary (selfRepoSlug), case-insensitively", async () => {
    writeSources("namespace: https://example.org/kg/\ncode_repo:\n  slug: Acme/app\n  path: .\ntrackers: []\n");
    const fetchImpl = makeMappingFetch([
      { teamKey: "KGA", repo: "acme/knowledge-graph-app", defaultBranch: "main", ticketingProvider: "linear" },
      { teamKey: "DOC", repo: "Acme/docs", defaultBranch: "main", ticketingProvider: "linear" },
    ]);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    let result: Record<string, unknown>;
    let printed = "";
    try {
      result = await kgScopeReconcileStep.run(
        makeContext(),
        { callbackUrl: "http://orch", workspaceDir: tmpDir, fetchImpl, selfRepoSlug: "Acme/Knowledge-Graph-App" },
        noopReporter,
      );
      printed = logSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    } finally {
      logSpy.mockRestore();
    }
    expect(result!.addedRepoSlugs).toEqual(["Acme/docs"]);
    expect(readSources()).not.toContain("knowledge-graph-app");
    expect(parseDocument(readSources()).errors).toHaveLength(0);
    expect(printed).toContain("skipping acme/knowledge-graph-app: it is this KG repo");
    // The self repo's team is still a valid tracker to add.
    expect(result!.addedTeamNames).toEqual(["KGA", "DOC"]);
  });

  const SCOPE_MAPPINGS: ScopeMapping[] = [
    { teamKey: "T0", repo: "org/r0", defaultBranch: "main", ticketingProvider: "linear" },
    { teamKey: "T1", repo: "org/r1", defaultBranch: "dev", ticketingProvider: "linear" },
    { teamKey: "T2", repo: "org/r2", defaultBranch: "main", ticketingProvider: "linear" },
  ];

  function templateManifest(trackersEmpty: string, reposEmpty: string): string {
    return [
      "# Knowledge graph sources",
      "# Edit with care.",
      "namespace: https://example.org/kg/",
      "code_repo:",
      "  slug: org/code",
      "  path: .",
      `trackers:${trackersEmpty}`,
      "#  - kind: linear",
      "#    team: ABC",
      "self_ingest: false",
      `secondary_repos:${reposEmpty}`,
      "#  - slug: owner/repo",
      "#    branch: main",
      "",
    ].join("\n");
  }

  async function runScope(
    mappings: ScopeMapping[],
    writeFileSyncImpl?: (path: string, data: string) => void,
  ): Promise<Record<string, unknown>> {
    return (await kgScopeReconcileStep.run(
      makeContext(),
      { callbackUrl: "http://orch", workspaceDir: tmpDir, fetchImpl: makeMappingFetch(mappings), writeFileSyncImpl },
      noopReporter,
    )) as unknown as Record<string, unknown>;
  }

  function expectScopeWritten(out: string, before: string): void {
    const doc = parseDocument(out);
    expect(doc.errors).toHaveLength(0);
    const json = doc.toJS() as { trackers: Array<{ team: string }>; secondary_repos: Array<{ slug: string }> };
    expect(json.trackers.map((t) => t.team)).toEqual(["T0", "T1", "T2"]);
    expect(json.secondary_repos.map((r) => r.slug)).toEqual(["org/r0", "org/r1", "org/r2"]);
    const comments = (s: string) => s.split("\n").filter((l) => l.startsWith("#"));
    expect(comments(out)).toEqual(comments(before));
  }

  for (const [label, empty] of [["flow-empty `[]`", " []"], ["block-empty", ""]] as const) {
    it(`fills template ${label} trackers and secondary_repos so the file parses`, async () => {
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      try {
        const before = templateManifest(empty, empty);
        writeSources(before);
        await runScope(SCOPE_MAPPINGS);
        const out = readSources();
        expectScopeWritten(out, before);
        expect(out).toContain(
          "trackers:\n  - kind: linear\n    team: T0\n    tier: secondary\n  - kind: linear\n    team: T1\n" +
            "    tier: secondary\n  - kind: linear\n    team: T2\n    tier: secondary\n#  - kind: linear\n",
        );
        expect(out).toContain("self_ingest: false\nsecondary_repos:\n  - slug: org/r0\n");
      } finally {
        vi.restoreAllMocks();
      }
    });
  }

  it("keeps unchanged lines byte-for-byte when both keys have entries and other values are empty", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const before = [
        "# header",
        "code_repo:",
        "  slug: org/code",
        "extra: []",
        "empty_block:",
        "trackers:",
        "    - kind: linear   # keep alignment",
        "      team: T0",
        "self_ingest: false",
        "secondary_repos:",
        "    - slug: org/r0    # trailing",
        "      branch: main",
        "# footer",
        "",
      ].join("\n");
      writeSources(before);
      await runScope(SCOPE_MAPPINGS);
      const out = readSources();
      const doc = parseDocument(out);
      expect(doc.errors).toHaveLength(0);
      const json = doc.toJS() as { trackers: Array<{ team: string }>; secondary_repos: Array<{ slug: string }> };
      expect(json.trackers.map((t) => t.team)).toEqual(["T0", "T1", "T2"]);
      expect(json.secondary_repos.map((r) => r.slug)).toEqual(["org/r0", "org/r1", "org/r2"]);
      const beforeLines = before.split("\n");
      const outLines = out.split("\n");
      // Every original line survives in order; only new entries are interleaved.
      let i = 0;
      for (const line of outLines) if (line === beforeLines[i]) i++;
      expect(i).toBe(beforeLines.length);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("adds only repos and leaves a bare `trackers:` alone when no team needs adding", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      writeSources(templateManifest("", " []"));
      await runScope(SCOPE_MAPPINGS.map((m) => ({ ...m, teamKey: "" })));
      const out = readSources();
      const doc = parseDocument(out);
      expect(doc.errors).toHaveLength(0);
      const json = doc.toJS() as { secondary_repos: Array<{ slug: string }> };
      expect(json.secondary_repos.map((r) => r.slug)).toEqual(["org/r0", "org/r1", "org/r2"]);
      expect(out).toContain("trackers:\n#  - kind: linear\n");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("moves a same-line comment after `[]` onto its own line instead of the last entry", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      writeSources(templateManifest(" []  # pending", " []"));
      await runScope(SCOPE_MAPPINGS);
      const out = readSources();
      expect(parseDocument(out).errors).toHaveLength(0);
      expect(out).toContain("    team: T2\n    tier: secondary\n  # pending\n");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("is idempotent: a second run on its own output logs 'scope in sync' and writes nothing", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      writeSources(templateManifest(" []", " []"));
      await runScope(SCOPE_MAPPINGS);
      const first = readSources();
      logSpy.mockClear();
      const writeSpy = vi.fn();
      await runScope(SCOPE_MAPPINGS, writeSpy);
      expect(logSpy).toHaveBeenCalledWith("[kg-scope-reconcile] scope in sync");
      expect(writeSpy).not.toHaveBeenCalled();
      expect(readSources()).toBe(first);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("throws, logs the generated text, and does not write when the output fails the parse check", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      // A scalar `trackers` is skipped by the splice, so the team additions never land.
      const before = "code_repo:\n  slug: org/code\ntrackers: nope\n";
      writeSources(before);
      const writeSpy = vi.fn();
      await expect(runScope(SCOPE_MAPPINGS, writeSpy)).rejects.toThrow(/kg-scope-reconcile/);
      expect(writeSpy).not.toHaveBeenCalled();
      const logged = errSpy.mock.calls.map((c) => c.join(" ")).join("\n");
      expect(logged).toContain("[kg-scope-reconcile]");
      expect(logged).toContain("trackers: nope");
      expect(warnSpy).toHaveBeenCalled();
      expect(readSources()).toBe(before);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("returns zero outputs and skips the fetch when RUN_PROGRESS_TOKEN is absent", async () => {
    delete process.env.RUN_PROGRESS_TOKEN;
    const unrouted = fakeFetch({});
    const fetchImpl = unrouted.fetch;
    const result = await kgScopeReconcileStep.run(
      makeContext(),
      { callbackUrl: "http://orch", workspaceDir: tmpDir, fetchImpl },
      noopReporter,
    );
    expect(result.addedRepos).toBe(0);
    expect(unrouted.calls).toHaveLength(0);
  });

  it("logs 'scope in sync' and writes nothing when every mapping is already configured", async () => {
    const before = [
      "code_repo:",
      "  slug: org/code-repo",
      "secondary_repos:",
      "  - slug: org/already-there",
      "    branch: main",
      "trackers:",
      "  - kind: linear",
      "    team: AII",
      "  - kind: linear",
      "    team: BDS",
      "",
    ].join("\n");
    writeSources(before);

    const fetchImpl = makeMappingFetch([
      { teamKey: "AII", repo: "org/code-repo", defaultBranch: "main", ticketingProvider: "linear" },
      { teamKey: "BDS", repo: "org/already-there", defaultBranch: "main", ticketingProvider: "linear" },
    ]);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    let result;
    try {
      result = await kgScopeReconcileStep.run(makeContext(), { callbackUrl: "http://orch", workspaceDir: tmpDir, fetchImpl }, noopReporter);
      expect(logSpy).toHaveBeenCalledWith("[kg-scope-reconcile] scope in sync");
    } finally {
      logSpy.mockRestore();
    }

    expect(result).toEqual({ addedRepos: 0, addedTeams: 0, addedRepoSlugs: [], addedTeamNames: [], mappedProjectCount: 2 });
    expect(readSources()).toBe(before);
  });

  it("adds a missing repo as a secondary_repos entry and logs added repos=1 teams=0", async () => {
    writeSources("trackers:\n  - kind: linear\n    team: AII\n");
    const fetchImpl = makeMappingFetch([
      { teamKey: "AII", repo: "org/new-repo", defaultBranch: "testing", ticketingProvider: "linear" },
    ]);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    let result;
    try {
      result = await kgScopeReconcileStep.run(makeContext(), { callbackUrl: "http://orch", workspaceDir: tmpDir, fetchImpl }, noopReporter);
      expect(logSpy).toHaveBeenCalledWith("[kg-scope-reconcile] added repos=1 teams=0");
    } finally {
      logSpy.mockRestore();
    }

    expect(result.addedRepos).toBe(1);
    expect(result.addedTeams).toBe(0);
    expect(result.addedRepoSlugs).toEqual(["org/new-repo"]);
    const after = readSources();
    expect(after).toContain("slug: org/new-repo");
    expect(after).toContain("branch: testing");
  });

  it("adds a missing team as a trackers entry and logs added repos=0 teams=1", async () => {
    writeSources("code_repo:\n  slug: org/code-repo\n");
    const fetchImpl = makeMappingFetch([
      { teamKey: "NEW", repo: "org/code-repo", defaultBranch: "main", ticketingProvider: "jira" },
    ]);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    let result;
    try {
      result = await kgScopeReconcileStep.run(makeContext(), { callbackUrl: "http://orch", workspaceDir: tmpDir, fetchImpl }, noopReporter);
      expect(logSpy).toHaveBeenCalledWith("[kg-scope-reconcile] added repos=0 teams=1");
    } finally {
      logSpy.mockRestore();
    }

    expect(result.addedRepos).toBe(0);
    expect(result.addedTeams).toBe(1);
    expect(result.addedTeamNames).toEqual(["NEW"]);
    const after = readSources();
    expect(after).toContain("team: NEW");
    expect(after).toContain("kind: jira");
    expect(after).toContain("tier: secondary");
  });

  it("never adds the code_repo slug to secondary_repos even though it isn't literally in the list", async () => {
    writeSources("code_repo:\n  slug: org/code-repo\n");
    const fetchImpl = makeMappingFetch([
      { teamKey: "AII", repo: "org/code-repo", defaultBranch: "main", ticketingProvider: "linear" },
    ]);
    const result = await kgScopeReconcileStep.run(makeContext(), { callbackUrl: "http://orch", workspaceDir: tmpDir, fetchImpl }, noopReporter);
    expect(result.addedRepos).toBe(0);
    expect(readSources()).not.toContain("secondary_repos");
  });

  it("two-mapping case: one already in sync, the other needs both a repo and a team addition (counts not conflated)", async () => {
    writeSources([
      "code_repo:",
      "  slug: org/code-repo",
      "trackers:",
      "  - kind: linear",
      "    team: AII",
      "",
    ].join("\n"));
    const fetchImpl = makeMappingFetch([
      { teamKey: "AII", repo: "org/code-repo", defaultBranch: "main", ticketingProvider: "linear" },
      { teamKey: "BDS", repo: "org/new-repo", defaultBranch: "main", ticketingProvider: "linear" },
    ]);
    const result = await kgScopeReconcileStep.run(makeContext(), { callbackUrl: "http://orch", workspaceDir: tmpDir, fetchImpl }, noopReporter);
    expect(result.addedRepos).toBe(1);
    expect(result.addedTeams).toBe(1);
    expect(result.addedRepoSlugs).toEqual(["org/new-repo"]);
    expect(result.addedTeamNames).toEqual(["BDS"]);
  });

  it("preserves comments, docs_sites, and existing entry order — new entries are strictly appended", async () => {
    const before = [
      "# top-level operator comment",
      "code_repo:",
      "  slug: org/code-repo",
      "",
      "secondary_repos:",
      "  - slug: org/existing-one # keep me",
      "    branch: testing",
      "",
      "trackers:",
      "  - kind: linear",
      "    team: AII",
      "",
      "docs_sites:",
      "  - url: https://docs.example.com",
      "    doc_globs:",
      "      - \"**/*.md\"",
      "      - \"guides/**\"",
      "",
    ].join("\n");
    writeSources(before);

    const fetchImpl = makeMappingFetch([
      { teamKey: "AII", repo: "org/code-repo", defaultBranch: "main", ticketingProvider: "linear" },
      { teamKey: "BDS", repo: "org/new-repo", defaultBranch: "main", ticketingProvider: "linear" },
    ]);
    const result = await kgScopeReconcileStep.run(makeContext(), { callbackUrl: "http://orch", workspaceDir: tmpDir, fetchImpl }, noopReporter);
    expect(result.addedRepos).toBe(1);
    expect(result.addedTeams).toBe(1);

    const after = readSources();
    // Every pre-existing line survives byte-for-byte, in order.
    for (const line of before.split("\n")) {
      if (line.length === 0) continue;
      expect(after).toContain(line);
    }
    // docs_sites block is untouched, including its nested block sequence.
    const docsSitesBefore = before.slice(before.indexOf("docs_sites:"));
    const docsSitesAfter = after.slice(after.indexOf("docs_sites:"));
    expect(docsSitesAfter.startsWith(docsSitesBefore.trimEnd())).toBe(true);
    // New entries land after the existing ones in each list.
    expect(after.indexOf("org/existing-one")).toBeLessThan(after.indexOf("org/new-repo"));
    expect(after.indexOf("team: AII")).toBeLessThan(after.indexOf("team: BDS"));
  });

  it("AII-613: preserves column-aligned trailing comments byte-for-byte on addition", async () => {
    const before = [
      "code_repo:",
      "  slug: org/code-repo",
      "",
      "secondary_repos:",
      "  - slug: org/existing-one        # keep aligned",
      "    branch: testing",
      "  - slug: org/second               # also aligned",
      "    branch: main",
      "",
      "trackers:",
      "  - kind: linear",
      "    team: AII                      # aligned too",
      "",
    ].join("\n");
    writeSources(before);

    const fetchImpl = makeMappingFetch([
      { teamKey: "AII", repo: "org/code-repo", defaultBranch: "main", ticketingProvider: "linear" },
      { teamKey: "BDS", repo: "org/new-repo", defaultBranch: "main", ticketingProvider: "linear" },
    ]);
    const result = await kgScopeReconcileStep.run(makeContext(), { callbackUrl: "http://orch", workspaceDir: tmpDir, fetchImpl }, noopReporter);
    expect(result.addedRepos).toBe(1);
    expect(result.addedTeams).toBe(1);

    const beforeLines = before.split("\n");
    const afterLines = readSources().split("\n");

    // Every pre-existing line survives byte-for-byte, in original relative order — additions
    // land at two splice points (secondary_repos, trackers), so the match isn't one contiguous
    // block, but each line's exact text and relative order must be preserved.
    let cursor = 0;
    for (const line of beforeLines) {
      const idx = afterLines.indexOf(line, cursor);
      expect(idx).toBeGreaterThanOrEqual(cursor);
      cursor = idx + 1;
    }

    // Only the new entries' lines were added (2 for the secondary, 3 for the tracker).
    expect(afterLines.length).toBe(beforeLines.length + 5);
  });

  it("AII-613: splices a new entry after a trailing comment on the last item", async () => {
    writeSources("secondary_repos:\n  - slug: org/only-one   # trailing comment\ntrackers:\n  - kind: linear\n    team: AII\n");
    const fetchImpl = makeMappingFetch([
      { teamKey: "AII", repo: "org/new-repo", defaultBranch: "main", ticketingProvider: "linear" },
    ]);
    const result = await kgScopeReconcileStep.run(makeContext(), { callbackUrl: "http://orch", workspaceDir: tmpDir, fetchImpl }, noopReporter);
    expect(result.addedRepos).toBe(1);

    const after = readSources();
    expect(after).toContain("  - slug: org/only-one   # trailing comment\n  - slug: org/new-repo\n");
  });

  it("dry run: writes the reconciled manifest into the scratch clone and logs it as not pushed", async () => {
    writeSources(templateManifest(" []", " []"));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    let result: Record<string, unknown>;
    try {
      result = (await kgScopeReconcileStep.run(
        makeContext(),
        { callbackUrl: "http://orch", workspaceDir: tmpDir, dryRun: true, fetchImpl: makeMappingFetch(SCOPE_MAPPINGS) },
        noopReporter,
      )) as unknown as Record<string, unknown>;
      expect(logSpy).toHaveBeenCalledWith("[kg-scope-reconcile] dry-run: added repos=3 teams=3 to the scratch clone (not pushed)");
    } finally {
      logSpy.mockRestore();
    }

    expectScopeWritten(readSources(), templateManifest(" []", " []"));
    expect(result).toEqual({
      addedRepos: 3,
      addedTeams: 3,
      addedRepoSlugs: ["org/r0", "org/r1", "org/r2"],
      addedTeamNames: ["T0", "T1", "T2"],
      mappedProjectCount: 3,
    });
  });

  it("dry run: the tracker step then fetches every reconciled team", async () => {
    writeSources("trackers: []\n");
    await kgScopeReconcileStep.run(
      makeContext(),
      { callbackUrl: "http://orch", workspaceDir: tmpDir, dryRun: true, fetchImpl: makeMappingFetch(SCOPE_MAPPINGS.slice(0, 2)) },
      noopReporter,
    );
    const tracker = fakeFetch({ "POST /api/runner/kg-tracker-data": { json: { issues: [], pageInfo: { hasNextPage: false, endCursor: null } } } });
    const result = await kgTrackerDataStep.run(
      makeContext(),
      { callbackUrl: "http://orch", workspaceDir: tmpDir, fetchImpl: tracker.fetch },
      noopReporter,
    );
    expect(tracker.calls).toHaveLength(2);
    expect(result.teamCounts.map((t: { team: string }) => t.team)).toEqual(["T0", "T1"]);
  });

  it("malformed sources.yml does not throw and reconciles from an empty manifest", async () => {
    writeSources("[broken\n  team: AII\n");
    const fetchImpl = makeMappingFetch([
      { teamKey: "AII", repo: "org/new-repo", defaultBranch: "main", ticketingProvider: "linear" },
    ]);
    const result = await kgScopeReconcileStep.run(makeContext(), { callbackUrl: "http://orch", workspaceDir: tmpDir, fetchImpl }, noopReporter);
    expect(result.addedRepos).toBe(1);
    expect(result.addedTeams).toBe(1);
    const after = readSources();
    expect(after).toContain("slug: org/new-repo");
    expect(after).toContain("team: AII");
  });

  it("drops a mapping with an unsafe/invalid repo slug and warns, without adding it", async () => {
    const fetchImpl = makeMappingFetch([
      { teamKey: "AII", repo: "not-a-repo-slug", defaultBranch: "main", ticketingProvider: "linear" },
    ]);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let result;
    try {
      result = await kgScopeReconcileStep.run(makeContext(), { callbackUrl: "http://orch", workspaceDir: tmpDir, fetchImpl }, noopReporter);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("unsafe/invalid repo"));
    } finally {
      warnSpy.mockRestore();
    }
    // The team is still new and gets added even though the repo was dropped.
    expect(result.addedRepos).toBe(0);
    expect(result.addedTeams).toBe(1);
  });

  it("drops an unsafe branch but still adds the repo without a branch key", async () => {
    const fetchImpl = makeMappingFetch([
      { teamKey: "AII", repo: "org/new-repo", defaultBranch: "-not-safe", ticketingProvider: "linear" },
    ]);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let result;
    try {
      result = await kgScopeReconcileStep.run(makeContext(), { callbackUrl: "http://orch", workspaceDir: tmpDir, fetchImpl }, noopReporter);
    } finally {
      warnSpy.mockRestore();
    }
    expect(result.addedRepos).toBe(1);
    const after = readSources();
    expect(after).toContain("slug: org/new-repo");
    expect(after).not.toContain("-not-safe");
  });

  it("soft-fails without throwing when the endpoint returns a non-2xx status", async () => {
    const fetchImpl = fakeFetch({ "POST /api/runner/kg-scope": { status: 500, json: { error: "Internal server error" } } }).fetch;
    const result = await kgScopeReconcileStep.run(makeContext(), { callbackUrl: "http://orch", workspaceDir: tmpDir, fetchImpl }, noopReporter);
    expect(result).toEqual({ addedRepos: 0, addedTeams: 0, addedRepoSlugs: [], addedTeamNames: [], mappedProjectCount: 0 });
  });

  it("soft-fails without throwing when the fetch rejects (network error)", async () => {
    const fetchImpl = fakeFetch({ "POST /api/runner/kg-scope": () => { throw new Error("network down"); } }).fetch;
    const result = await kgScopeReconcileStep.run(makeContext(), { callbackUrl: "http://orch", workspaceDir: tmpDir, fetchImpl }, noopReporter);
    expect(result.addedRepos).toBe(0);
  });
});

// ── pipeline-loader wiring for kg-snapshot-push ───────────────────────────────

import { loadPipelineDefinition } from "../pipeline/pipeline-loader.js";

const KG_REFRESH_PIPELINE_YAML = `id: kg-refresh
steps:
  - id: clone
    type: clone
  - id: kg-scope-reconcile
    type: custom
    moduleId: kg-scope-reconcile
  - id: kg-tracker-data
    type: custom
    moduleId: kg-tracker-data
  - id: kg-snapshot-push
    type: custom
    moduleId: kg-snapshot-push
`;

describe("applyWiring for kg-snapshot-push", () => {
  it("wires inputs from clone outputs", () => {
    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_REFRESH_PIPELINE_YAML,
    });

    const step = pipeline.steps.find((s) => s.id === "kg-snapshot-push");
    expect(step).toBeDefined();
    expect(step!.inputs).toBeDefined();

    const ctx = makeContext();
    ctx.setOutputs("clone", {
      workspaceDir: "/ws",
      repoOwner: "org",
      repoRepo: "repo",
      githubToken: "tok",
      clonedRef: "abc123",
    });

    const inputs = ctx.resolveInputs(step!.inputs);
    expect(inputs.workspaceDir).toBe("/ws");
    expect(inputs.githubToken).toBe("tok");
    expect(inputs.clonedRef).toBe("abc123");
    expect(inputs.defaultBranch).toBe("main");
    expect(inputs.repoOwner).toBe("org");
    expect(inputs.repoRepo).toBe("repo");
  });

  it("wires scope from kg-scope-reconcile outputs", () => {
    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_REFRESH_PIPELINE_YAML,
    });

    const step = pipeline.steps.find((s) => s.id === "kg-snapshot-push");
    const ctx = makeContext();
    ctx.setOutputs("clone", { workspaceDir: "/ws" });
    ctx.setOutputs("kg-scope-reconcile", {
      addedRepos: 1,
      addedTeams: 1,
      addedRepoSlugs: ["org/new-repo"],
      addedTeamNames: ["BDS"],
      mappedProjectCount: 3,
    });

    const inputs = ctx.resolveInputs(step!.inputs) as { scope: { addedRepos: string[]; addedTeams: string[]; mappedProjectCount: number } };
    expect(inputs.scope).toEqual({ addedRepos: ["org/new-repo"], addedTeams: ["BDS"], mappedProjectCount: 3 });
  });

  it("defaults scope to empty when kg-scope-reconcile did not run (skipped, no outputs)", () => {
    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_REFRESH_PIPELINE_YAML,
    });

    const step = pipeline.steps.find((s) => s.id === "kg-snapshot-push");
    const ctx = makeContext();
    ctx.setOutputs("clone", { workspaceDir: "/ws" });
    // kg-scope-reconcile outputs not set — step was skipped

    const inputs = ctx.resolveInputs(step!.inputs) as { scope: { addedRepos: string[]; addedTeams: string[]; mappedProjectCount: number } };
    expect(inputs.scope).toEqual({ addedRepos: [], addedTeams: [], mappedProjectCount: 0 });
  });
});

describe("applyWiring for kg-scope-reconcile", () => {
  it("wires callbackUrl, workspaceDir, and dryRun from context", () => {
    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_REFRESH_PIPELINE_YAML,
    });

    const step = pipeline.steps.find((s) => s.id === "kg-scope-reconcile");
    expect(step).toBeDefined();

    const ctx = makeContext({ callbackUrl: "http://orchestrator", kgDryRun: true });
    ctx.setOutputs("clone", { workspaceDir: "/ws" });

    const inputs = ctx.resolveInputs(step!.inputs);
    expect(inputs.callbackUrl).toBe("http://orchestrator");
    expect(inputs.workspaceDir).toBe("/ws");
    expect(inputs.dryRun).toBe(true);
  });
});

// ── pipeline-loader wiring for kg-tracker-data ────────────────────────────────

describe("applyWiring for kg-tracker-data", () => {
  it("wires callbackUrl from context data and workspaceDir from clone outputs", () => {
    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_REFRESH_PIPELINE_YAML,
    });

    const step = pipeline.steps.find((s) => s.id === "kg-tracker-data");
    expect(step).toBeDefined();
    expect(step!.inputs).toBeDefined();

    const ctx = makeContext({ callbackUrl: "http://orchestrator" });
    ctx.setOutputs("clone", {
      workspaceDir: "/ws",
      repoOwner: "org",
      repoRepo: "repo",
      githubToken: "tok",
      clonedRef: "abc123",
    });

    const inputs = ctx.resolveInputs(step!.inputs);
    expect(inputs.callbackUrl).toBe("http://orchestrator");
    expect(inputs.workspaceDir).toBe("/ws");
  });
});

// ── runKgRefresh() happy and failure paths ────────────────────────────────────

import { resolveKgRefreshInputs, runKgRefresh, devHarnessKgCloneStep, makeDevHarnessDependencyAuthStep } from "../pipeline/kg-refresh-run.js";
import type { StepModule } from "../pipeline/types.js";

function makeStepModule(outputs: Record<string, unknown> = {}, throwErr?: Error): StepModule {
  return {
    run: async () => {
      if (throwErr) throw throwErr;
      return outputs;
    },
  };
}

const RESULT = "POST /runner/result";
const PROGRESS = "POST /runner/progress";
const KG_SCOPE = "POST /api/runner/kg-scope";

/** The orchestrator's runner routes for a kg-refresh run: the result route accepts the report. */
function runnerApi(routes: Routes = {}): FakeFetch {
  return fakeFetch({ [RESULT]: kgRefreshResultAccepted, ...routes });
}

function resultBodies(orchestrator: FakeFetch): Array<Record<string, unknown>> {
  return orchestrator.calls.filter((c) => c.path === "/runner/result").map((c) => JSON.parse(c.body) as Record<string, unknown>);
}

/** A dispatched run's envelope, built by the producer the KgRefresh workflow calls. */
function dispatchedRunConfig(overrides: Partial<KgRefreshRunConfigInput> = {}): string {
  return encodeRunConfig(buildKgRefreshRunConfig({
    kgSourceRepo: "BuildDownAI/knowledge-graph-ai-implement",
    issueIdentifier: "KG-REFRESH · trigger-1",
    ...overrides,
  }));
}

/** The run config `npm run dev:run -- --phase kg-refresh` encodes (src/dev-harness/index.ts), plus `extra`. */
function devHarnessRunConfig(extra: Partial<RunConfigV1> = {}): string {
  return encodeRunConfig({
    v: 1,
    issue: { id: "6f1c2a0e-8d4b-4c3e-9a7f-2b5d1e0c4a91", identifier: "KG-DEV", title: "KG refresh (local dev)", description: "Local dev kg-refresh run" },
    runnerPhase: "kg-refresh",
    baseBranch: "main",
    ...extra,
  });
}

describe("runKgRefresh — harness stop boundary", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = testDir("kgrun-until");
    vi.stubEnv("GITHUB_OWNER", "org");
    vi.stubEnv("GITHUB_REPO", "kg-repo");
    vi.stubEnv("GITHUB_TOKEN", "tok");
    vi.stubEnv("AI_IMPLEMENT_DEP_TOKEN_OVERRIDE", "operator-token");
    vi.stubEnv("AI_IMPLEMENT_KG_DRY_RUN", "true");
    for (const key of ["RUN_TOKEN", "RUNNER_CALLBACK_URL", "RUN_PROGRESS_TOKEN", "AI_IMPLEMENT_RUN_CONFIG", "AI_IMPLEMENT_WORKSPACE_MODE"]) {
      vi.stubEnv(key, "");
    }
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each(["kg-ingest", "  kg-ingest  ", undefined, "   ", "unknown-step"])(
    "honors the inclusive boundary %s through the real runner",
    async (untilStep) => {
      vi.stubEnv("AI_IMPLEMENT_UNTIL_STEP", untilStep);
      const clone = vi.fn(async () => ({ workspaceDir: tmpDir }));
      const ingest = vi.fn(async () => ({ statsFile: null }));
      const push = vi.fn(async () => ({ snapshotPushed: false, commitSha: null }));
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const result = await runKgRefresh({
          workspaceDir: tmpDir,
          reporter: noopReporter,
          stepsOverride: {
            clone: { run: clone },
            dependencyAuth: makeStepModule({ acquired: false }),
            kgScopeReconcile: makeStepModule(),
            kgTrackerData: makeStepModule(),
            kgIngest: { run: ingest },
            kgSnapshotPush: { run: push },
          },
        });
        if (untilStep === "unknown-step") {
          expect(result.exitCode).toBe(1);
          expect(error).toHaveBeenCalledWith(expect.stringContaining('Unknown stopAfterStep "unknown-step" in pipeline "kg-refresh"'));
          expect(clone).not.toHaveBeenCalled();
          expect(ingest).not.toHaveBeenCalled();
          expect(push).not.toHaveBeenCalled();
        } else {
          expect(result.exitCode).toBe(0);
          expect(clone).toHaveBeenCalledTimes(1);
          expect(ingest).toHaveBeenCalledTimes(1);
          expect(push).toHaveBeenCalledTimes(untilStep?.trim() ? 0 : 1);
        }
      } finally {
        error.mockRestore();
      }
    },
  );
});

describe("runKgRefresh", () => {
  let tmpDir: string;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    tmpDir = testDir("kgrun");
    originalEnv = { ...process.env };
    process.env.GITHUB_OWNER = "org";
    process.env.GITHUB_REPO = "kg-repo";
    process.env.GITHUB_TOKEN = "tok";
    process.env.GITHUB_DEFAULT_BRANCH = "main";
    process.env.WORKSPACE_DIR = tmpDir;
  });

  afterEach(() => {
    // Restore env
    for (const k of ["GITHUB_OWNER", "GITHUB_REPO", "GITHUB_TOKEN", "GITHUB_DEFAULT_BRANCH", "WORKSPACE_DIR", "RUN_TOKEN", "RUNNER_CALLBACK_URL", "RUN_PROGRESS_TOKEN", "AI_IMPLEMENT_RUN_CONFIG"]) {
      if (originalEnv[k] === undefined) delete process.env[k];
      else process.env[k] = originalEnv[k];
    }
  });

  /** A valid configured envelope with raw modelSettings; encoding would drop an unknown key first. */
  function configuredEnvelopeWithModelSettings(modelSettings: unknown): string {
    const snapshot = makeSnapshot();
    const encoded = encodeTrustedRunConfig({
      v: 1,
      issue: baseIssue,
      runnerPhase: "kg-refresh",
      agentConfig: snapshot,
      credentials: { version: 1, modelAuthGrant: makeGrant(snapshot, { expiresAt: Date.now() + 60_000 }) },
    });
    const cfg = JSON.parse(Buffer.from(encoded, "base64").toString("utf-8")) as Record<string, unknown>;
    cfg.modelSettings = modelSettings;
    return Buffer.from(JSON.stringify(cfg), "utf-8").toString("base64");
  }
  const unknownSettingWarnings = (warn: { mock: { calls: unknown[][] } }): string[] =>
    warn.mock.calls.map(([line]) => String(line))
      .filter((line) => line.includes("[run-config] Ignoring unsupported model settings keys"));

  it.each([
    ["one unknown key", { "gpt-impl": { futureTuning: "SENTINEL-WARN" } }, 1],
    ["known keys only", { "gpt-impl": { turnLimits: { implementation: 40 } } }, 0],
  ])("logs the unsupported model settings warning %s once per run", async (_label, modelSettings, expected) => {
    process.env.AI_IMPLEMENT_RUN_CONFIG = configuredEnvelopeWithModelSettings(modelSettings);
    process.env.AI_IMPLEMENT_MODEL_AUTH_DISPATCH_ID = EXPECTED.dispatchId;
    process.env.AI_IMPLEMENT_MODEL_AUTH_PROJECT_KEY = EXPECTED.projectKey;
    process.env.AI_IMPLEMENT_MODEL_AUTH_BACKEND = EXPECTED.backend;
    process.env.AI_IMPLEMENT_MODEL_AUTH_URL = "https://orchestrator.invalid/model-auth";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await runKgRefresh({
        workspaceDir: tmpDir,
        configured: { modelAuthClient: fakeClient() },
        stepsOverride: {
          clone: makeStepModule({ workspaceDir: tmpDir, repoOwner: "org", repoRepo: "kg-repo", githubToken: "tok", clonedRef: "abc" }),
          kgIngest: makeStepModule({ statsFile: null }),
          kgSnapshotPush: makeStepModule({ snapshotPushed: true, commitSha: "sha123" }),
        },
        reporter: { report: async () => undefined },
      });
      expect(result.exitCode).toBe(0);
      const lines = unknownSettingWarnings(warn);
      expect(lines).toHaveLength(expected);
      if (expected > 0) expect(lines[0]).not.toContain("SENTINEL-WARN");
    } finally {
      warn.mockRestore();
      for (const key of [
        "AI_IMPLEMENT_RUN_CONFIG", "AI_IMPLEMENT_MODEL_AUTH_DISPATCH_ID", "AI_IMPLEMENT_MODEL_AUTH_PROJECT_KEY",
        "AI_IMPLEMENT_MODEL_AUTH_BACKEND", "AI_IMPLEMENT_MODEL_AUTH_URL",
      ]) delete process.env[key];
    }
  });

  it("returns exitCode 0 when all steps succeed", async () => {
    const result = await runKgRefresh({
      workspaceDir: tmpDir,
      stepsOverride: {
        clone: makeStepModule({ workspaceDir: tmpDir, repoOwner: "org", repoRepo: "kg-repo", githubToken: "tok", clonedRef: "abc" }),
        kgIngest: makeStepModule({ statsFile: null }),
        kgSnapshotPush: makeStepModule({ snapshotPushed: true, commitSha: "sha123" }),
      },
      reporter: { report: async () => undefined },
    });
    expect(result.exitCode).toBe(0);
  });

  it("returns exitCode 1 when kg-snapshot-push throws KG_SNAPSHOT_MISSING", async () => {
    const result = await runKgRefresh({
      workspaceDir: tmpDir,
      stepsOverride: {
        clone: makeStepModule({ workspaceDir: tmpDir, repoOwner: "org", repoRepo: "kg-repo", githubToken: "tok", clonedRef: "abc" }),
        kgIngest: makeStepModule({ statsFile: null }),
        kgSnapshotPush: makeStepModule({}, new KgSnapshotMissingError("no parts")),
      },
      reporter: { report: async () => undefined },
    });
    expect(result.exitCode).toBe(1);
  });

  it("reports failureCode KG_SNAPSHOT_TRACKER_REGRESSION when push step throws KgSnapshotTrackerRegressionError", async () => {
    process.env.RUNNER_CALLBACK_URL = "http://orch";
    process.env.RUN_TOKEN = "run-tok";
    const orchestrator = runnerApi();
    const result = await runKgRefresh({
      workspaceDir: tmpDir,
      stepsOverride: {
        clone: makeStepModule({ workspaceDir: tmpDir, repoOwner: "org", repoRepo: "kg-repo", githubToken: "tok", clonedRef: "abc" }),
        kgIngest: makeStepModule({ statsFile: null }),
        kgSnapshotPush: makeStepModule({}, new KgSnapshotTrackerRegressionError("previous snapshot has tracker files")),
      },
      reporter: { report: async () => undefined },
      fetchImpl: orchestrator.fetch,
    });
    delete process.env.RUNNER_CALLBACK_URL;
    delete process.env.RUN_TOKEN;
    expect(result.exitCode).toBe(1);
    expect(resultBodies(orchestrator).some((r) => r.failureCode === "KG_SNAPSHOT_TRACKER_REGRESSION")).toBe(true);
  });

  it("reports guardVerdict: 'refused' and the part table for a real (non-dry-run) KgSnapshotTrackerRegressionError (AII-638)", async () => {
    process.env.RUNNER_CALLBACK_URL = "http://orch";
    process.env.RUN_TOKEN = "run-tok";
    const orchestrator = runnerApi();
    const result = await runKgRefresh({
      workspaceDir: tmpDir,
      stepsOverride: {
        clone: makeStepModule({ workspaceDir: tmpDir, repoOwner: "org", repoRepo: "kg-repo", githubToken: "tok", clonedRef: "abc" }),
        kgIngest: makeStepModule({ statsFile: null }),
        kgSnapshotPush: makeStepModule(
          {},
          new KgSnapshotTrackerRegressionError(
            "content regression detected — comment.nt: shrank from 9995 to 3793 lines (below 50% threshold)",
            [{ part: "comment.nt", prev: "9995", new: "3793" }],
          ),
        ),
      },
      reporter: { report: async () => undefined },
      fetchImpl: orchestrator.fetch,
    });
    delete process.env.RUNNER_CALLBACK_URL;
    delete process.env.RUN_TOKEN;
    expect(result.exitCode).toBe(1);
    const failureResult = resultBodies(orchestrator).find((r) => r.failureCode === "KG_SNAPSHOT_TRACKER_REGRESSION");
    expect(failureResult?.guardVerdict).toBe("refused");
    expect(failureResult?.partTable).toEqual([{ part: "comment.nt", prev: "9995", new: "3793" }]);
    expect(failureResult).not.toHaveProperty("snapshotPr");
  });

  it("reports a held shrink as a failure with guardVerdict 'held', the PR fields and the part table (AII-1253)", async () => {
    process.env.RUNNER_CALLBACK_URL = "http://orch";
    process.env.RUN_TOKEN = "run-tok";
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const orchestrator = runnerApi();
    try {
      const result = await runKgRefresh({
        workspaceDir: tmpDir,
        stepsOverride: {
          clone: makeStepModule({ workspaceDir: tmpDir, repoOwner: "org", repoRepo: "kg-repo", githubToken: "tok", clonedRef: "abc" }),
          kgIngest: makeStepModule({ statsFile: null }),
          kgSnapshotPush: makeStepModule(
            {},
            new KgSnapshotHeldError(
              "content regression detected — comment.nt: shrank",
              [{ part: "comment.nt", prev: "9995", new: "3793" }],
              21,
              "deadbeef",
              "kg-refresh/20260912T100000Z",
            ),
          ),
        },
        reporter: { report: async () => undefined },
        fetchImpl: orchestrator.fetch,
      });
      expect(result.exitCode).toBe(1);
      const captured = resultBodies(orchestrator);
      const failure = captured.find((r) => r.failureCode === "KG_SNAPSHOT_HELD");
      expect(failure).toMatchObject({
        outcome: "failure",
        guardVerdict: "held",
        snapshotPr: 21,
        snapshotCommit: "deadbeef",
        snapshotBranch: "kg-refresh/20260912T100000Z",
        partTable: [{ part: "comment.nt", prev: "9995", new: "3793" }],
      });
      expect(captured.some((r) => r.outcome === "success")).toBe(false);
      expect(errSpy.mock.calls.some((c) => String(c[0]).includes("[kg-refresh] run failed: KG_SNAPSHOT_HELD"))).toBe(true);
    } finally {
      errSpy.mockRestore();
      delete process.env.RUNNER_CALLBACK_URL;
      delete process.env.RUN_TOKEN;
    }
  });

  it("omits guardVerdict and partTable for a real (non-dry-run) failure that is not a tracker regression", async () => {
    process.env.RUNNER_CALLBACK_URL = "http://orch";
    process.env.RUN_TOKEN = "run-tok";
    const orchestrator = runnerApi();
    const result = await runKgRefresh({
      workspaceDir: tmpDir,
      stepsOverride: {
        clone: makeStepModule({ workspaceDir: tmpDir, repoOwner: "org", repoRepo: "kg-repo", githubToken: "tok", clonedRef: "abc" }),
        kgIngest: makeStepModule({ statsFile: null }),
        kgSnapshotPush: makeStepModule({}, new KgSnapshotMissingError("no parts")),
      },
      reporter: { report: async () => undefined },
      fetchImpl: orchestrator.fetch,
    });
    delete process.env.RUNNER_CALLBACK_URL;
    delete process.env.RUN_TOKEN;
    expect(result.exitCode).toBe(1);
    const failureResult = resultBodies(orchestrator).find((r) => r.failureCode === "KG_SNAPSHOT_MISSING");
    expect(failureResult?.guardVerdict).toBeUndefined();
    expect(failureResult?.partTable).toBeUndefined();
  });

  it("maps KgSnapshotFileTooLargeError to failureCode KG_SNAPSHOT_FILE_TOO_LARGE (AII-1498)", async () => {
    process.env.RUNNER_CALLBACK_URL = "http://orch";
    process.env.RUN_TOKEN = "run-tok";
    const orchestrator = runnerApi();
    const result = await runKgRefresh({
      workspaceDir: tmpDir,
      stepsOverride: {
        clone: makeStepModule({ workspaceDir: tmpDir, repoOwner: "org", repoRepo: "kg-repo", githubToken: "tok", clonedRef: "abc" }),
        kgIngest: makeStepModule({ statsFile: null }),
        kgSnapshotPush: makeStepModule({}, new KgSnapshotFileTooLargeError([{ path: "snapshot/parts/commit.nt", bytes: 96 * 1024 * 1024 }])),
      },
      reporter: { report: async () => undefined },
      fetchImpl: orchestrator.fetch,
    });
    delete process.env.RUNNER_CALLBACK_URL;
    delete process.env.RUN_TOKEN;
    expect(result.exitCode).toBe(1);
    expect(resultBodies(orchestrator).some((r) => r.failureCode === "KG_SNAPSHOT_FILE_TOO_LARGE")).toBe(true);
  });

  it("returns exitCode 1 when kgTrackerData throws KgTrackerDataFetchError", async () => {
    const result = await runKgRefresh({
      workspaceDir: tmpDir,
      stepsOverride: {
        clone: makeStepModule({ workspaceDir: tmpDir, repoOwner: "org", repoRepo: "kg-repo", githubToken: "tok", clonedRef: "abc" }),
        kgTrackerData: makeStepModule({}, new KgTrackerDataFetchError("orchestrator returned 502")),
        kgSnapshotPush: makeStepModule({ snapshotPushed: true, commitSha: "sha123" }),
      },
      reporter: { report: async () => undefined },
    });
    expect(result.exitCode).toBe(1);
  });

  describe("step progress reporting", () => {
    const stepsOverride = () => ({
      clone: makeStepModule({ workspaceDir: tmpDir, repoOwner: "org", repoRepo: "kg-repo", githubToken: "tok", clonedRef: "abc" }),
      kgIngest: makeStepModule({ statsFile: null }),
      kgSnapshotPush: makeStepModule({ snapshotPushed: true, commitSha: "sha123" }),
    });

    /** The orchestrator for a run with a callback URL and a progress token. The real kg-scope-reconcile step reaches it
     *  through the global fetch, the reporter and the result post through `fetchImpl`; its mapping set is empty. */
    function recorder(progress: Reply = progressAccepted) {
      const orchestrator = runnerApi({ [PROGRESS]: progress, [KG_SCOPE]: { json: [] } }).install();
      const calls = () => orchestrator.calls.map((c) => ({
        url: c.url.href,
        authorization: c.headers.get("authorization") ?? undefined,
        body: c.body,
        kind: c.path === "/runner/progress" ? "progress" : c.path === "/runner/result" ? "result" : "other",
      }));
      return { calls, fetchImpl: orchestrator.fetch };
    }

    beforeEach(() => {
      process.env.RUNNER_CALLBACK_URL = "http://orch";
      process.env.RUN_TOKEN = "run-tok";
      delete process.env.RUN_PROGRESS_TOKEN;
      delete process.env.AI_IMPLEMENT_RUN_CONFIG;
    });

    it("posts one { step } body per step report with the bearer token, before the result", async () => {
      process.env.RUN_PROGRESS_TOKEN = "  prog-tok  ";
      const { calls, fetchImpl } = recorder();
      const result = await runKgRefresh({ workspaceDir: tmpDir, stepsOverride: stepsOverride(), fetchImpl });
      expect(result.exitCode).toBe(0);
      const progress = calls().filter((c) => c.kind === "progress");
      expect(progress.length).toBeGreaterThan(1);
      for (const call of progress) {
        expect(call.url).toBe("http://orch/runner/progress");
        expect(call.authorization).toBe("Bearer prog-tok");
        expect(JSON.parse(call.body as string)).toMatchObject({ step: { id: expect.any(String), status: expect.any(String) } });
      }
      const clone = progress.map((c) => (JSON.parse(c.body as string) as { step: { id: string; status: string; outputs: object } }).step).filter((s) => s.id === "clone");
      expect(clone.map((s) => s.status)).toEqual(["running", "passed"]);
      expect(JSON.stringify(progress.map((c) => c.body))).not.toContain("githubToken");
      expect(calls().findIndex((c) => c.kind === "result")).toBeGreaterThan(calls().map((c) => c.kind).lastIndexOf("progress"));
    });

    it("sends no progress post without a token", async () => {
      process.env.RUN_PROGRESS_TOKEN = "   ";
      const { calls, fetchImpl } = recorder();
      const result = await runKgRefresh({ workspaceDir: tmpDir, stepsOverride: stepsOverride(), fetchImpl });
      expect(result.exitCode).toBe(0);
      expect(calls().some((c) => c.kind === "progress")).toBe(false);
    });

    it("sends no progress post without a callback URL", async () => {
      process.env.RUN_PROGRESS_TOKEN = "prog-tok";
      delete process.env.RUNNER_CALLBACK_URL;
      const { calls, fetchImpl } = recorder();
      const result = await runKgRefresh({ workspaceDir: tmpDir, stepsOverride: stepsOverride(), fetchImpl });
      expect(result.exitCode).toBe(0);
      expect(calls()).toEqual([]);
    });

    it("keeps exit code 0 when the progress post answers 409 no-refresh-in-flight", async () => {
      process.env.RUN_PROGRESS_TOKEN = "prog-tok";
      const { calls, fetchImpl } = recorder({ status: 409, json: { error: "no-refresh-in-flight" } });
      const result = await runKgRefresh({ workspaceDir: tmpDir, stepsOverride: stepsOverride(), fetchImpl });
      expect(result.exitCode).toBe(0);
      expect(calls().some((c) => c.kind === "progress")).toBe(true);
    });

    it("keeps exit code 0 when the progress post rejects", async () => {
      process.env.RUN_PROGRESS_TOKEN = "prog-tok";
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      // The reporter backs off 250/1000/2500 ms between attempts; collapse the delays.
      const realSetTimeout = globalThis.setTimeout;
      const timeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) =>
        realSetTimeout(fn, ms && ms >= 250 ? 0 : ms)) as unknown as typeof setTimeout);
      const { fetchImpl } = recorder(() => { throw new Error("network down"); });
      try {
        const result = await runKgRefresh({ workspaceDir: tmpDir, stepsOverride: stepsOverride(), fetchImpl });
        expect(result.exitCode).toBe(0);
      } finally {
        timeoutSpy.mockRestore();
      }
    });
  });

  it("envelope kgSourceRepo survives decode and runnerPhase is kg-refresh", () => {
    const encoded = encodeRunConfig({
      v: 1,
      issue: { id: "kg-1", identifier: "AII-493", title: "KG refresh", description: "refresh" },
      runnerPhase: "kg-refresh",
      kgSourceRepo: "BuildDownAI/knowledge-graph-ai-implement",
    });
    const decoded = decodeRunConfig(encoded);
    expect(decoded.runnerPhase).toBe("kg-refresh");
    expect(decoded.kgSourceRepo).toBe("BuildDownAI/knowledge-graph-ai-implement");
  });
});

// ── kg-refresh execution-path selection ──────────────────────────────────────

import { resolveExecutionPath } from "../runner-mode.js";

describe("kg-refresh execution path selection (resolveExecutionPath with github-actions default)", () => {
  it("default mode resolves to github-actions (the kg-refresh fallback)", () => {
    expect(resolveExecutionPath("default", "github-actions")).toBe("github-actions");
  });

  it("gha mode resolves to github-actions regardless of mapping default", () => {
    expect(resolveExecutionPath("gha", "fly-machines")).toBe("github-actions");
  });

  it("fly mode resolves to fly-machines", () => {
    expect(resolveExecutionPath("fly", "github-actions")).toBe("fly-machines");
  });

  it("local mode resolves to local-docker", () => {
    expect(resolveExecutionPath("local", "github-actions")).toBe("local-docker");
  });

  it("gha mode resolves to github-actions for a Fly mapping", () => {
    expect(resolveExecutionPath("gha", "fly-machines")).toBe("github-actions");
  });
});

// ── kgIngestStep unit tests ───────────────────────────────────────────────────

type FakeProcess = EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };

function makeFakeProcess(
  exitCode: number,
  stdoutLines: string[] = [],
  stderrLines: string[] = [],
): FakeProcess {
  const proc = new EventEmitter() as FakeProcess;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  setImmediate(() => {
    for (const line of stdoutLines) {
      proc.stdout.emit("data", Buffer.from(line + "\n"));
    }
    proc.stdout.emit("end");
    for (const line of stderrLines) {
      proc.stderr.emit("data", Buffer.from(line + "\n"));
    }
    proc.stderr.emit("end");
    proc.emit("close", exitCode);
  });
  return proc;
}

describe("kgIngestStep", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = testDir("kgingest");
  });
  it.each([false, true])("prefers image code when workspace code exists=%s", async (workspaceCode) => {
    const operations: unknown[][] = [];
    const spawnImpl = vi.fn(() => makeFakeProcess(0, ['{"quads":1}']) as unknown as ChildProcess);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await kgIngestStep.run(makeContext(), {
        workspaceDir: tmpDir,
        codeRepoDir: "/code",
        reposRootDir: "/repos",
        ghToken: "test-token",
        existsSyncImpl: (p) => p === "/opt/kg-base/kg_ingest" ||
          (workspaceCode && p === join(tmpDir, "kg_ingest")) || p === join(tmpDir, "tracker-data.json"),
        rmSyncImpl: (p, opts) => { operations.push(["remove", p, opts]); },
        cpSyncImpl: (src, dest, opts) => { operations.push(["copy", src, dest, opts]); },
        readFileSyncImpl: (p) => {
          expect(p).toBe("/opt/kg-base/.base-commit");
          return "bf368755\n";
        },
        mkdirSyncImpl: () => undefined,
        writeFileSyncImpl: () => undefined,
        spawnImpl,
      }, noopReporter);
      expect(operations).toEqual(["kg_ingest", "kg_query", "ontology"].flatMap((dir) => [
        ["remove", join(tmpDir, dir), { recursive: true, force: true }],
        ["copy", `/opt/kg-base/${dir}`, join(tmpDir, dir), { recursive: true }],
      ]));
      expect(spawnImpl).toHaveBeenCalledExactlyOnceWith("/opt/kg-base/.venv/bin/python",
        ["-m", "kg_ingest", "refresh", "--code-repo", "/code", "--repos-root", "/repos", "--tracker-data", join(tmpDir, "tracker-data.json")],
        { cwd: tmpDir, stdio: ["ignore", "pipe", "pipe"], env: expect.objectContaining({ GH_TOKEN: "test-token" }) });
      expect(log).toHaveBeenCalledWith("[kg-ingest] KG code: /opt/kg-base @ bf368755");
    } finally {
      log.mockRestore();
    }
  });

  it("fails before spawning when neither image nor workspace has KG code", async () => {
    const spawnImpl = vi.fn();
    const err = await kgIngestStep.run(makeContext(), {
      workspaceDir: tmpDir, codeRepoDir: "/code", existsSyncImpl: () => false, spawnImpl,
    }, noopReporter).catch((e) => e);
    expect(err).toBeInstanceOf(KgIngestError);
    expect(err.message).toContain("no KG code: the runner image has no /opt/kg-base and the KG repository has no kg_ingest");
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it("spawns python -m kg_ingest refresh with --code-repo and --tracker-data when both present", async () => {
    const log = vi.spyOn(console, "log");
    const capturedArgs: string[][] = [];
    const capturedCwd: string[] = [];
    const spawnImpl = (cmd: string, args: string[], opts: { cwd: string }) => {
      capturedArgs.push([cmd, ...args]);
      capturedCwd.push(opts.cwd);
      return makeFakeProcess(0, ['{"quads":100,"vectors":50,"docPages":5,"durationSec":10}']) as unknown as ChildProcess;
    };
    const writtenFiles: Array<[string, string]> = [];

    writeFileSync(join(tmpDir, "tracker-data.json"), "[]");

    await kgIngestStep.run(
      makeContext(),
      {
        workspaceDir: tmpDir,
        codeRepoDir: "/some/code-repo",
        spawnImpl,
        writeFileSyncImpl: (p, d) => writtenFiles.push([p, d]),
        mkdirSyncImpl: () => undefined,
        existsSyncImpl: (p) => p === join(tmpDir, "kg_ingest") || p === join(tmpDir, "tracker-data.json"),
      },
      noopReporter,
    );

    // venv setup: python3 -m venv .venv, then pip install -r requirements.txt
    expect(capturedArgs[0]).toEqual(["python3", "-m", "venv", ".venv"]);
    expect(capturedArgs[1]).toEqual([join(tmpDir, ".venv", "bin", "pip"), "install", "-r", "requirements.txt"]);
    // main ingest uses the venv python
    expect(capturedArgs[2]).toEqual([join(tmpDir, ".venv", "bin", "python"), "-m", "kg_ingest", "refresh", "--code-repo", "/some/code-repo", "--tracker-data", join(tmpDir, "tracker-data.json")]);
    expect(capturedCwd[2]).toBe(tmpDir);
    expect(writtenFiles).toHaveLength(2);
    const statsEntry = writtenFiles.find(([p]) => p.endsWith("kg-stats.json"))!;
    expect(statsEntry[0]).toBe(join(tmpDir, "ai-output", "kg-stats.json"));
    const stats = JSON.parse(statsEntry[1]) as Record<string, unknown>;
    expect(stats.quads).toBe(100);
    expect(stats.vectors).toBe(50);
    expect(log).toHaveBeenCalledWith("[kg-ingest] KG code: workspace");
    log.mockRestore();
  });

  it("spawns without --tracker-data when tracker-data.json is absent", async () => {
    const capturedArgs: string[][] = [];
    const spawnImpl = (cmd: string, args: string[]) => {
      capturedArgs.push([cmd, ...args]);
      return makeFakeProcess(0, ['{"quads":50}']) as unknown as ChildProcess;
    };

    await kgIngestStep.run(
      makeContext(),
      {
        workspaceDir: tmpDir,
        codeRepoDir: "/repo",
        spawnImpl,
        writeFileSyncImpl: () => undefined,
        mkdirSyncImpl: () => undefined,
        existsSyncImpl: (p) => p === join(tmpDir, "kg_ingest"),
      },
      noopReporter,
    );

    expect(capturedArgs[2]).toEqual([join(tmpDir, ".venv", "bin", "python"), "-m", "kg_ingest", "refresh", "--code-repo", "/repo"]);
    expect(capturedArgs[2]).not.toContain("--tracker-data");
  });

  it("throws KgIngestError with 'no code repo in workspace' when codeRepoDir is absent", async () => {
    const spawnImpl = vi.fn(() => makeFakeProcess(0, ['{"quads":0}']) as unknown as ChildProcess);

    const err = await kgIngestStep
      .run(
        makeContext(),
        {
          workspaceDir: tmpDir,
          spawnImpl,
          writeFileSyncImpl: () => undefined,
          mkdirSyncImpl: () => undefined,
          existsSyncImpl: (p) => p === join(tmpDir, "kg_ingest"),
        },
        noopReporter,
      )
      .catch((e) => e);

    expect(err).toBeInstanceOf(KgIngestError);
    expect((err as KgIngestError).outputTail).toContain("no code repo in workspace");
  });

  it("does not call spawnImpl when codeRepoDir is absent", async () => {
    const spawnImpl = vi.fn(() => makeFakeProcess(0, []) as unknown as ChildProcess);

    await kgIngestStep
      .run(
        makeContext(),
        {
          workspaceDir: tmpDir,
          spawnImpl,
          writeFileSyncImpl: () => undefined,
          mkdirSyncImpl: () => undefined,
          existsSyncImpl: (p) => p === join(tmpDir, "kg_ingest"),
        },
        noopReporter,
      )
      .catch(() => {});

    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it("throws KgIngestError with exit code and last 40 lines on non-zero exit", async () => {
    const errorLines = Array.from({ length: 50 }, (_, i) => `line ${i}`);
    const spawnImpl = () =>
      makeFakeProcess(2, [], errorLines) as unknown as ChildProcess;

    const err = await kgIngestStep
      .run(makeContext(), { workspaceDir: tmpDir, codeRepoDir: "/fake/code-repo", spawnImpl, existsSyncImpl: (p) => p === join(tmpDir, "kg_ingest") }, noopReporter)
      .catch((e) => e);

    expect(err).toBeInstanceOf(KgIngestError);
    expect((err as KgIngestError).exitCode).toBe(2);
    expect((err as KgIngestError).code).toBe("KG_INGEST_FAILED");
    // tail should contain only the last 40 of 50 lines
    const tail = (err as KgIngestError).outputTail;
    expect(tail).toContain("line 49");
    expect(tail).not.toContain("line 9\n");
  });

  it("throws KgIngestError when python3 -m venv exits non-zero", async () => {
    let callCount = 0;
    const spawnImpl = () => {
      callCount++;
      // only venv setup fails; pip install and ingest would succeed but won't be reached
      return makeFakeProcess(callCount === 1 ? 1 : 0, []) as unknown as ChildProcess;
    };

    const err = await kgIngestStep
      .run(makeContext(), { workspaceDir: tmpDir, codeRepoDir: "/fake/code-repo", spawnImpl, existsSyncImpl: (p) => p === join(tmpDir, "kg_ingest") }, noopReporter)
      .catch((e) => e);

    expect(err).toBeInstanceOf(KgIngestError);
    expect((err as KgIngestError).exitCode).toBe(1);
    expect(callCount).toBe(1);
  });

  it("throws KgIngestError when pip install -r requirements.txt exits non-zero", async () => {
    let callCount = 0;
    const spawnImpl = () => {
      callCount++;
      // venv setup succeeds, pip install fails
      return makeFakeProcess(callCount === 2 ? 3 : 0, []) as unknown as ChildProcess;
    };

    const err = await kgIngestStep
      .run(makeContext(), { workspaceDir: tmpDir, codeRepoDir: "/fake/code-repo", spawnImpl, existsSyncImpl: (p) => p === join(tmpDir, "kg_ingest") }, noopReporter)
      .catch((e) => e);

    expect(err).toBeInstanceOf(KgIngestError);
    expect((err as KgIngestError).exitCode).toBe(3);
    expect(callCount).toBe(2);
  });

  it("ingest failure tail does not contain venv-setup or pip-install output", async () => {
    let callCount = 0;
    const spawnImpl = () => {
      callCount++;
      if (callCount <= 2) {
        // setup phases succeed but emit recognisable output
        return makeFakeProcess(0, [`setup-output-${callCount}`]) as unknown as ChildProcess;
      }
      // main ingest fails
      return makeFakeProcess(2, [], ["ingest-error-line"]) as unknown as ChildProcess;
    };

    const err = await kgIngestStep
      .run(makeContext(), { workspaceDir: tmpDir, codeRepoDir: "/fake/code-repo", spawnImpl, existsSyncImpl: (p) => p === join(tmpDir, "kg_ingest") }, noopReporter)
      .catch((e) => e);

    expect(err).toBeInstanceOf(KgIngestError);
    const tail = (err as KgIngestError).outputTail;
    expect(tail).toContain("ingest-error-line");
    expect(tail).not.toContain("setup-output-1");
    expect(tail).not.toContain("setup-output-2");
  });

  it("parses stats JSON from stdout and writes ai-output/kg-stats.json", async () => {
    const statsJson = '{"quads":1234,"vectors":56,"docPages":7,"durationSec":8.9}';
    const spawnImpl = () =>
      makeFakeProcess(0, ["some log line", statsJson, "another log"]) as unknown as ChildProcess;

    const written: Array<[string, string]> = [];
    await kgIngestStep.run(
      makeContext(),
      {
        workspaceDir: tmpDir,
        codeRepoDir: "/fake/code-repo",
        spawnImpl,
        writeFileSyncImpl: (p, d) => written.push([p, d]),
        mkdirSyncImpl: () => undefined,
        existsSyncImpl: (p) => p === join(tmpDir, "kg_ingest"),
      },
      noopReporter,
    );

    expect(written).toHaveLength(2);
    const statsEntry = written.find(([p]) => p.endsWith("kg-stats.json"))!;
    const stats = JSON.parse(statsEntry[1]) as Record<string, unknown>;
    expect(stats.quads).toBe(1234);
    expect(stats.vectors).toBe(56);
    expect(stats.docPages).toBe(7);
  });

  it("outputs sourceResults from ai-output/source-results.json, dropping malformed entries", async () => {
    const spawnImpl = () => makeFakeProcess(0, ['{"quads":1}']) as unknown as ChildProcess;
    const good = { source: "code-repo", kind: "code", status: "success", reason: "", counts: { files: 3 } };
    const result = await kgIngestStep.run(
      makeContext(),
      {
        workspaceDir: tmpDir,
        codeRepoDir: "/fake/code-repo",
        spawnImpl,
        writeFileSyncImpl: () => undefined,
        mkdirSyncImpl: () => undefined,
        existsSyncImpl: (p: string) => p === join(tmpDir, "kg_ingest") || p.endsWith("source-results.json"),
        readFileSyncImpl: () => JSON.stringify([good, { source: "x", status: "bogus" }, "junk"]),
      },
      noopReporter,
    );
    expect(result.sourceResults).toEqual([good]);
  });

  it("outputs empty sourceResults when source-results.json is absent or malformed", async () => {
    const spawnImpl = () => makeFakeProcess(0, ['{"quads":1}']) as unknown as ChildProcess;
    const base = {
      workspaceDir: tmpDir,
      codeRepoDir: "/fake/code-repo",
      spawnImpl,
      writeFileSyncImpl: () => undefined,
      mkdirSyncImpl: () => undefined,
    };
    const absent = await kgIngestStep.run(makeContext(), { ...base, existsSyncImpl: (p) => p === join(tmpDir, "kg_ingest") }, noopReporter);
    expect(absent.sourceResults).toEqual([]);
    const malformed = await kgIngestStep.run(
      makeContext(),
      { ...base, existsSyncImpl: (p: string) => p === join(tmpDir, "kg_ingest") || p.endsWith("source-results.json"), readFileSyncImpl: () => "{not json" },
      noopReporter,
    );
    expect(malformed.sourceResults).toEqual([]);
  });

  it("falls back to counting .nt lines when no stats JSON on stdout", async () => {
    const spawnImpl = () =>
      makeFakeProcess(0, ["ingesting...", "done"]) as unknown as ChildProcess;

    const written: Array<[string, string]> = [];
    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "a.nt"), "<s> <p> <o> .\n".repeat(100));
    writeFileSync(join(tmpDir, "snapshot", "parts", "b.nt"), "<s> <p> <o> .\n".repeat(50));

    await kgIngestStep.run(
      makeContext(),
      {
        workspaceDir: tmpDir,
        codeRepoDir: "/fake/code-repo",
        spawnImpl,
        writeFileSyncImpl: (p, d) => written.push([p, d]),
        mkdirSyncImpl: () => undefined,
        existsSyncImpl: (p) => p !== "/opt/kg-base/kg_ingest" && !p.endsWith("tracker-data.json"),
      },
      noopReporter,
    );

    expect(written).toHaveLength(2);
    const statsEntry = written.find(([p]) => p.endsWith("kg-stats.json"))!;
    const stats = JSON.parse(statsEntry[1]) as Record<string, unknown>;
    expect(stats.quads).toBe(150);
    expect(stats.vectors).toBe(0);
    expect(stats.docPages).toBe(0);
  });

  it("writes stats with quads=0 when no stats JSON and snapshot/parts is absent", async () => {
    const spawnImpl = () =>
      makeFakeProcess(0, []) as unknown as ChildProcess;

    const written: Array<[string, string]> = [];
    await kgIngestStep.run(
      makeContext(),
      {
        workspaceDir: tmpDir,
        codeRepoDir: "/fake/code-repo",
        spawnImpl,
        writeFileSyncImpl: (p, d) => written.push([p, d]),
        mkdirSyncImpl: () => undefined,
        existsSyncImpl: (p) => p === join(tmpDir, "kg_ingest"),
      },
      noopReporter,
    );

    expect(written).toHaveLength(2);
    const statsEntry = written.find(([p]) => p.endsWith("kg-stats.json"))!;
    const stats = JSON.parse(statsEntry[1]) as Record<string, unknown>;
    expect(stats.quads).toBe(0);
    expect(stats.vectors).toBe(0);
    expect(stats.docPages).toBe(0);
  });

  it("passes GH_TOKEN in subprocess env for the ingest process when ghToken is provided", async () => {
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    let callCount = 0;
    const spawnImpl = (_cmd: string, _args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv }) => {
      callCount++;
      if (callCount === 3) capturedEnv = opts.env; // third call is the main ingest
      return makeFakeProcess(0, ['{"quads":10}']) as unknown as ChildProcess;
    };

    await kgIngestStep.run(
      makeContext(),
      {
        workspaceDir: tmpDir,
        codeRepoDir: "/repo",
        spawnImpl,
        ghToken: "dep-token-xyz",
        writeFileSyncImpl: () => undefined,
        mkdirSyncImpl: () => undefined,
        existsSyncImpl: (p) => p === join(tmpDir, "kg_ingest"),
      },
      noopReporter,
    );

    expect(capturedEnv?.GH_TOKEN).toBe("dep-token-xyz");
  });

  it("does not set GH_TOKEN in subprocess env when ghToken is absent", async () => {
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    let callCount = 0;
    const spawnImpl = (_cmd: string, _args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv }) => {
      callCount++;
      if (callCount === 3) capturedEnv = opts.env;
      return makeFakeProcess(0, ['{"quads":10}']) as unknown as ChildProcess;
    };

    await kgIngestStep.run(
      makeContext(),
      {
        workspaceDir: tmpDir,
        codeRepoDir: "/repo",
        spawnImpl,
        writeFileSyncImpl: () => undefined,
        mkdirSyncImpl: () => undefined,
        existsSyncImpl: (p) => p === join(tmpDir, "kg_ingest"),
      },
      noopReporter,
    );

    // process.env is passed through unchanged — no new object means no injection
    expect(capturedEnv).toBe(process.env);
  });

  it("logs exactly one warn line mentioning GH_TOKEN when ghToken is absent", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const spawnImpl = () => makeFakeProcess(0, ['{"quads":10}']) as unknown as ChildProcess;
      await kgIngestStep.run(
        makeContext(),
        {
          workspaceDir: tmpDir,
          codeRepoDir: "/repo",
          spawnImpl,
          writeFileSyncImpl: () => undefined,
          mkdirSyncImpl: () => undefined,
          existsSyncImpl: (p) => p === join(tmpDir, "kg_ingest"),
        },
        noopReporter,
      );

      const ghWarns = warnSpy.mock.calls.filter(([msg]) => String(msg).includes("GH_TOKEN"));
      expect(ghWarns).toHaveLength(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("does not log the ghToken value in any console.log output", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const spawnImpl = () => makeFakeProcess(0, ['{"quads":10}']) as unknown as ChildProcess;
      await kgIngestStep.run(
        makeContext(),
        {
          workspaceDir: tmpDir,
          codeRepoDir: "/repo",
          spawnImpl,
          ghToken: "super-secret-dep-token",
          writeFileSyncImpl: () => undefined,
          mkdirSyncImpl: () => undefined,
          existsSyncImpl: (p) => p === join(tmpDir, "kg_ingest"),
        },
        noopReporter,
      );

      for (const call of logSpy.mock.calls) {
        for (const arg of call) {
          expect(String(arg)).not.toContain("super-secret-dep-token");
        }
      }
    } finally {
      logSpy.mockRestore();
    }
  });
});

// ── kgIngestStep — pull request cache ─────────────────────────────────────────

describe("kgIngestStep — pull request cache", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = testDir("kgingest-pr-cache");
  });
  afterEach(() => vi.unstubAllEnvs());

  const cacheFile = () => join(tmpDir, "ai-output", "pr-cache.json.gz");

  function harness(overrides: { getStatus?: number; getThrows?: boolean; putStatus?: number; putThrows?: boolean } = {}) {
    const calls: Array<{ url: string; method: string; authorization: string | null }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      calls.push({ url, method, authorization: new Headers(init?.headers).get("authorization") });
      if (method === "GET") {
        if (overrides.getThrows) throw new Error("network down");
        const status = overrides.getStatus ?? 404;
        return new Response(status === 200 ? Buffer.from("cached-bytes") : null, { status });
      }
      if (overrides.putThrows) throw new Error("put down");
      return new Response(null, { status: overrides.putStatus ?? 200 });
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  }

  function runIngest(fetchImpl: typeof fetch, options: {
    callbackUrl?: string; exitCode?: number; cacheExists?: boolean; stderrLines?: string[];
  }) {
    const captured: string[][] = [];
    const spawnImpl = (_cmd: string, args: string[]) => {
      captured.push(args);
      return makeFakeProcess(options.exitCode ?? 0, [], options.stderrLines) as unknown as ChildProcess;
    };
    return {
      captured,
      result: kgIngestStep.run(makeContext(), {
        workspaceDir: tmpDir,
        codeRepoDir: "/repo",
        kgBaseMode: true,
        callbackUrl: options.callbackUrl,
        spawnImpl,
        fetchImpl,
        writeFileSyncImpl: () => undefined,
        mkdirSyncImpl: () => undefined,
        existsSyncImpl: (p) => options.cacheExists === true && p === cacheFile(),
      }, noopReporter),
    };
  }

  it("downloads the cache and passes --pr-cache when the GET returns 200", async () => {
    vi.stubEnv("RUN_PROGRESS_TOKEN", "tok");
    mkdirSync(join(tmpDir, "ai-output"), { recursive: true });
    writeFileSync(cacheFile(), "cache-out");
    const { calls, fetchImpl } = harness({ getStatus: 200 });

    const { captured, result } = runIngest(fetchImpl, { callbackUrl: "http://orch", cacheExists: true });
    await result;

    expect(captured[0]).toContain("--pr-cache");
    expect(captured[0]).toContain(join(tmpDir, "pr-cache.in.json.gz"));
    // The flag is passed only after the complete GET body is on disk.
    expect(readFileSync(join(tmpDir, "pr-cache.in.json.gz"), "utf8")).toBe("cached-bytes");
    expect(calls[0]).toMatchObject({ url: "http://orch/api/runner/kg-pr-cache", method: "GET", authorization: "Bearer tok" });
    expect(calls.some(call => call.method === "PUT")).toBe(true);
  });

  it.each([404, 500])("leaves --pr-cache out and logs when the GET returns %i", async (status) => {
    vi.stubEnv("RUN_PROGRESS_TOKEN", "tok");
    const { fetchImpl } = harness({ getStatus: status });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const { captured, result } = runIngest(fetchImpl, { callbackUrl: "http://orch" });
      await result;
      expect(captured[0]).not.toContain("--pr-cache");
      expect(log.mock.calls.some(([line]) => String(line).startsWith("[kg-ingest] pr cache:"))).toBe(true);
    } finally {
      log.mockRestore();
    }
  });

  it("leaves --pr-cache out and logs when the GET throws", async () => {
    vi.stubEnv("RUN_PROGRESS_TOKEN", "tok");
    const { fetchImpl } = harness({ getThrows: true });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const { captured, result } = runIngest(fetchImpl, { callbackUrl: "http://orch" });
      await result;
      expect(captured[0]).not.toContain("--pr-cache");
      expect(log.mock.calls.some(([line]) => String(line).includes("network down"))).toBe(true);
    } finally {
      log.mockRestore();
    }
  });

  it("uploads the cache even when the ingest fails", async () => {
    vi.stubEnv("RUN_PROGRESS_TOKEN", "tok");
    mkdirSync(join(tmpDir, "ai-output"), { recursive: true });
    writeFileSync(cacheFile(), "cache-out");
    const { calls, fetchImpl } = harness({ getStatus: 404 });

    const { result } = runIngest(fetchImpl, { callbackUrl: "http://orch", exitCode: 1, cacheExists: true, stderrLines: ["boom"] });
    const err = await result.catch((e: unknown) => e);

    expect(err).toBeInstanceOf(KgIngestError);
    expect((err as KgIngestError).exitCode).toBe(1);
    expect((err as KgIngestError).outputTail).toContain("boom");
    expect(calls.some(call => call.method === "PUT")).toBe(true);
  });

  it("uploads the cache when the ingest process fails to spawn", async () => {
    vi.stubEnv("RUN_PROGRESS_TOKEN", "tok");
    mkdirSync(join(tmpDir, "ai-output"), { recursive: true });
    writeFileSync(cacheFile(), "cache-out");
    const { calls, fetchImpl } = harness({ getStatus: 404 });
    const spawnImpl = () => {
      const proc = new EventEmitter() as FakeProcess;
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      setImmediate(() => proc.emit("error", new Error("spawn fail")));
      return proc as unknown as ChildProcess;
    };

    const err = await kgIngestStep.run(makeContext(), {
      workspaceDir: tmpDir,
      codeRepoDir: "/repo",
      kgBaseMode: true,
      callbackUrl: "http://orch",
      spawnImpl,
      fetchImpl,
      writeFileSyncImpl: () => undefined,
      mkdirSyncImpl: () => undefined,
      existsSyncImpl: (p) => p === cacheFile(),
    }, noopReporter).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(KgIngestError);
    expect(calls.some(call => call.method === "PUT")).toBe(true);
  });

  it("resolves when the PUT returns an error", async () => {
    vi.stubEnv("RUN_PROGRESS_TOKEN", "tok");
    mkdirSync(join(tmpDir, "ai-output"), { recursive: true });
    writeFileSync(cacheFile(), "cache-out");
    const { fetchImpl } = harness({ getStatus: 404, putStatus: 500 });

    const { result } = runIngest(fetchImpl, { callbackUrl: "http://orch", cacheExists: true });
    await expect(result).resolves.toBeDefined();
  });

  it("resolves when the PUT throws", async () => {
    vi.stubEnv("RUN_PROGRESS_TOKEN", "tok");
    mkdirSync(join(tmpDir, "ai-output"), { recursive: true });
    writeFileSync(cacheFile(), "cache-out");
    const { fetchImpl } = harness({ getStatus: 404, putThrows: true });

    const { result } = runIngest(fetchImpl, { callbackUrl: "http://orch", cacheExists: true });
    await expect(result).resolves.toBeDefined();
  });

  it("makes no fetch calls without a callback URL", async () => {
    vi.stubEnv("RUN_PROGRESS_TOKEN", "tok");
    const fetchImpl = vi.fn() as unknown as typeof fetch;

    const { result } = runIngest(fetchImpl, {});
    await result;

    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("makes no fetch calls without a progress token", async () => {
    vi.stubEnv("RUN_PROGRESS_TOKEN", "");
    const fetchImpl = vi.fn() as unknown as typeof fetch;

    const { result } = runIngest(fetchImpl, { callbackUrl: "http://orch" });
    await result;

    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

// ── kgIngestStep — log file and signal echo ───────────────────────────────────

describe("isSignalLine", () => {
  it.each([
    ["== spine ingest ==", true],
    ["  == section header  ", true],
    ["prs: 0", true],
    ["   prs: 0", true],
    ["commits: 120", true],
    ["pr_error: boom", true],
    ["people: 42", true],
    ["issues: 7", true],
    ["tracker: field 'x' missing from 3/10", true],
    ["KG_PR_CACHE: loaded", true],
    ["KG_PR_CACHE: ignored", true],
    ["secondary repo foo/bar SKIPPED", true],
    ["some random output line", false],
    ["people joined the call", false],
    ['{"quads":100}', false],
    ["", false],
  ])("isSignalLine(%s) === %s", (line, expected) => {
    expect(isSignalLine(line)).toBe(expected);
  });
});

describe("kgIngestStep — log file and signal echo", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = testDir("kgingest-log");
  });
  it("writes kg-ingest.log with all stdout lines and echoes only signal lines", async () => {
    const lines = ["== spine ingest ==", "   prs: 0", "   pr_error: boom", "noise line"];
    const spawnImpl = () => makeFakeProcess(0, lines) as unknown as ChildProcess;

    const written: Array<[string, string]> = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      await kgIngestStep.run(
        makeContext(),
        {
          workspaceDir: tmpDir,
          codeRepoDir: "/fake/code-repo",
          spawnImpl,
          writeFileSyncImpl: (p, d) => written.push([p, d]),
          mkdirSyncImpl: () => undefined,
          existsSyncImpl: (p) => p === join(tmpDir, "kg_ingest"),
        },
        noopReporter,
      );

      const logEntry = written.find(([p]) => p.endsWith("kg-ingest.log"));
      expect(logEntry).toBeDefined();
      const logContent = logEntry![1].split("\n");
      expect(logContent).toContain("== spine ingest ==");
      expect(logContent).toContain("   prs: 0");
      expect(logContent).toContain("   pr_error: boom");
      expect(logContent).toContain("noise line");

      expect(logSpy).toHaveBeenCalledWith("[kg-ingest] == spine ingest ==");
      expect(logSpy).toHaveBeenCalledWith("[kg-ingest]    prs: 0");
      expect(logSpy).toHaveBeenCalledWith("[kg-ingest]    pr_error: boom");
      expect(logSpy).not.toHaveBeenCalledWith("[kg-ingest] noise line");
    } finally {
      logSpy.mockRestore();
    }
  });

  it("writes kg-ingest.log on failure (finally path)", async () => {
    let callCount = 0;
    const spawnImpl = () => {
      callCount++;
      // venv (1) and pip (2) succeed; main ingest (3) fails
      if (callCount >= 3) {
        return makeFakeProcess(2, [], ["pr_error: boom", "secondary repo SKIPPED"]) as unknown as ChildProcess;
      }
      return makeFakeProcess(0) as unknown as ChildProcess;
    };

    const written: Array<[string, string]> = [];

    await kgIngestStep
      .run(
        makeContext(),
        {
          workspaceDir: tmpDir,
          codeRepoDir: "/fake/code-repo",
          spawnImpl,
          writeFileSyncImpl: (p, d) => written.push([p, d]),
          mkdirSyncImpl: () => undefined,
          existsSyncImpl: (p) => p === join(tmpDir, "kg_ingest"),
        },
        noopReporter,
      )
      .catch(() => {});

    const logEntry = written.find(([p]) => p.endsWith("kg-ingest.log"));
    expect(logEntry).toBeDefined();
    const logContent = logEntry![1].split("\n");
    expect(logContent).toContain("pr_error: boom");
    expect(logContent).toContain("secondary repo SKIPPED");
  });

  it("echoes stderr signal lines to console", async () => {
    const spawnImpl = () =>
      makeFakeProcess(0, ['{"quads":0}'], ["tracker: field 'x' missing from 2/5"]) as unknown as ChildProcess;

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      await kgIngestStep.run(
        makeContext(),
        {
          workspaceDir: tmpDir,
          codeRepoDir: "/fake/code-repo",
          spawnImpl,
          writeFileSyncImpl: () => undefined,
          mkdirSyncImpl: () => undefined,
          existsSyncImpl: (p) => p === join(tmpDir, "kg_ingest"),
        },
        noopReporter,
      );

      expect(logSpy).toHaveBeenCalledWith("[kg-ingest] tracker: field 'x' missing from 2/5");
    } finally {
      logSpy.mockRestore();
    }
  });

  it("does not echo noise lines from stdout to console", async () => {
    const spawnImpl = () =>
      makeFakeProcess(0, ["building index...", '{"quads":100}']) as unknown as ChildProcess;

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      await kgIngestStep.run(
        makeContext(),
        {
          workspaceDir: tmpDir,
          codeRepoDir: "/fake/code-repo",
          spawnImpl,
          writeFileSyncImpl: () => undefined,
          mkdirSyncImpl: () => undefined,
          existsSyncImpl: (p) => p === join(tmpDir, "kg_ingest"),
        },
        noopReporter,
      );

      expect(logSpy).not.toHaveBeenCalledWith("[kg-ingest] building index...");
      expect(logSpy).not.toHaveBeenCalledWith('[kg-ingest] {"quads":100}');
    } finally {
      logSpy.mockRestore();
    }
  });
});

// ── kg-refresh pipeline order ─────────────────────────────────────────────────

describe("kg-refresh pipeline order", () => {
  it("step IDs are clone → kg-scope-reconcile → dependency-auth → clone-code-repo → clone-secondary-repos → kg-tracker-data → kg-ingest → kg-snapshot-push (no agent step)", () => {
    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml");
    const ids = pipeline.steps.map((s) => s.id);
    expect(ids).toEqual([
      "clone",
      "kg-scope-reconcile",
      "dependency-auth",
      "clone-code-repo",
      "clone-secondary-repos",
      "kg-tracker-data",
      "kg-ingest",
      "kg-snapshot-push",
    ]);
  });
});

// ── kg-ingest wiring in pipeline-loader ──────────────────────────────────────

describe("applyWiring for kg-ingest", () => {
  const KG_INGEST_PIPELINE_YAML = `id: kg-refresh
steps:
  - id: clone
    type: clone
  - id: clone-code-repo
    type: clone
  - id: kg-ingest
    type: custom
    moduleId: kg-ingest
`;

  it("wires workspaceDir from clone outputs and codeRepoDir from clone-code-repo outputs", () => {
    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_INGEST_PIPELINE_YAML,
    });

    const step = pipeline.steps.find((s) => s.id === "kg-ingest");
    expect(step).toBeDefined();

    const ctx = makeContext();
    ctx.setOutputs("clone", { workspaceDir: "/ws", githubToken: "tok", clonedRef: "abc" });
    ctx.setOutputs("clone-code-repo", { workspaceDir: "/ws/code-repo" });

    const inputs = ctx.resolveInputs(step!.inputs);
    expect(inputs.workspaceDir).toBe("/ws");
    expect(inputs.codeRepoDir).toBe("/ws/code-repo");
  });

  it("omits codeRepoDir when clone-code-repo was skipped (outputs empty)", () => {
    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_INGEST_PIPELINE_YAML,
    });

    const step = pipeline.steps.find((s) => s.id === "kg-ingest");
    expect(step).toBeDefined();

    const ctx = makeContext();
    ctx.setOutputs("clone", { workspaceDir: "/ws", githubToken: "tok", clonedRef: "abc" });
    ctx.setOutputs("clone-code-repo", {}); // skipped — no outputs

    const inputs = ctx.resolveInputs(step!.inputs);
    expect(inputs.workspaceDir).toBe("/ws");
    expect(inputs.codeRepoDir).toBeUndefined();
  });

  it("wires reposRootDir when clone-secondary-repos ran (outputs contain clonedCount)", () => {
    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_INGEST_PIPELINE_YAML,
    });

    const step = pipeline.steps.find((s) => s.id === "kg-ingest");
    expect(step).toBeDefined();

    const ctx = makeContext();
    ctx.setOutputs("clone", { workspaceDir: "/ws", githubToken: "tok", clonedRef: "abc" });
    ctx.setOutputs("clone-code-repo", {});
    ctx.setOutputs("clone-secondary-repos", { clonedCount: 0 });

    const inputs = ctx.resolveInputs(step!.inputs);
    expect(inputs.reposRootDir).toBe("/ws/repos");
  });

  it("omits reposRootDir when clone-secondary-repos was skipped (no outputs)", () => {
    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_INGEST_PIPELINE_YAML,
    });

    const step = pipeline.steps.find((s) => s.id === "kg-ingest");
    expect(step).toBeDefined();

    const ctx = makeContext();
    ctx.setOutputs("clone", { workspaceDir: "/ws", githubToken: "tok", clonedRef: "abc" });
    ctx.setOutputs("clone-code-repo", {});
    // clone-secondary-repos outputs not set — step was skipped

    const inputs = ctx.resolveInputs(step!.inputs);
    expect(inputs.reposRootDir).toBeUndefined();
  });

  it("includes ghToken from ctx.data.dependencyToken when set", () => {
    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_INGEST_PIPELINE_YAML,
    });

    const step = pipeline.steps.find((s) => s.id === "kg-ingest");
    expect(step).toBeDefined();

    const ctx = makeContext({ dependencyToken: "dep-tok-abc" });
    ctx.setOutputs("clone", { workspaceDir: "/ws" });
    ctx.setOutputs("clone-code-repo", { workspaceDir: "/ws/code-repo" });

    const inputs = ctx.resolveInputs(step!.inputs);
    expect(inputs.ghToken).toBe("dep-tok-abc");
  });

  it("omits ghToken when ctx.data.dependencyToken is absent", () => {
    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_INGEST_PIPELINE_YAML,
    });

    const step = pipeline.steps.find((s) => s.id === "kg-ingest");
    expect(step).toBeDefined();

    const ctx = makeContext(); // no dependencyToken
    ctx.setOutputs("clone", { workspaceDir: "/ws" });
    ctx.setOutputs("clone-code-repo", {});

    const inputs = ctx.resolveInputs(step!.inputs);
    expect(inputs.ghToken).toBeUndefined();
  });
});

// ── KgIngestError → KG_INGEST_FAILED failure code ────────────────────────────

describe("runKgRefresh — KgIngestError maps to KG_INGEST_FAILED", () => {
  let tmpDir: string;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    tmpDir = testDir("kgrun-ingest");
    originalEnv = { ...process.env };
    process.env.GITHUB_OWNER = "org";
    process.env.GITHUB_REPO = "kg-repo";
    process.env.GITHUB_TOKEN = "tok";
    process.env.GITHUB_DEFAULT_BRANCH = "main";
    process.env.WORKSPACE_DIR = tmpDir;
    process.env.RUNNER_CALLBACK_URL = "http://orch";
    process.env.RUN_TOKEN = "run-tok";
  });

  afterEach(() => {
    for (const k of ["GITHUB_OWNER", "GITHUB_REPO", "GITHUB_TOKEN", "GITHUB_DEFAULT_BRANCH", "WORKSPACE_DIR", "RUN_TOKEN", "RUNNER_CALLBACK_URL"]) {
      if (originalEnv[k] === undefined) delete process.env[k];
      else process.env[k] = originalEnv[k];
    }
  });

  it("returns exitCode 1 and posts failureCode KG_INGEST_FAILED when kgIngestStep throws KgIngestError", async () => {
    const orchestrator = runnerApi();
    const result = await runKgRefresh({
      workspaceDir: tmpDir,
      stepsOverride: {
        clone: makeStepModule({ workspaceDir: tmpDir, repoOwner: "org", repoRepo: "kg-repo", githubToken: "tok", clonedRef: "abc" }),
        kgIngest: makeStepModule({}, new KgIngestError(1, "output tail from ingest")),
      },
      reporter: { report: async () => undefined },
      fetchImpl: orchestrator.fetch,
    });
    const capturedResults = resultBodies(orchestrator);
    expect(result.exitCode).toBe(1);
    expect(capturedResults.some((r) => r.failureCode === "KG_INGEST_FAILED")).toBe(true);
  });
});

// ── runKgRefresh — result sink (AII-2531) ────────────────────────────────────

describe("runKgRefresh — result sink", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = testDir("kgrun-sink");
    vi.stubEnv("GITHUB_OWNER", "org");
    vi.stubEnv("GITHUB_REPO", "kg-repo");
    vi.stubEnv("GITHUB_TOKEN", "tok");
    vi.stubEnv("RUNNER_CALLBACK_URL", "http://orch");
    vi.stubEnv("RUN_TOKEN", "run-tok");
    vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", "");
    vi.stubEnv("RUN_PROGRESS_TOKEN", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function steps(kgSnapshotPush = makeStepModule({ snapshotPushed: true, commitSha: "sha123" })) {
    return {
      clone: makeStepModule({ workspaceDir: tmpDir, repoOwner: "org", repoRepo: "kg-repo", githubToken: "tok", clonedRef: "abc" }),
      kgIngest: makeStepModule({ statsFile: null }),
      kgSnapshotPush,
    };
  }

  it("a successful refresh gives the sink one body and posts no callback", async () => {
    const orchestrator = runnerApi();
    const bodies: Array<Record<string, unknown>> = [];
    const result = await runKgRefresh({
      workspaceDir: tmpDir,
      stepsOverride: steps(),
      reporter: { report: async () => undefined },
      fetchImpl: orchestrator.fetch,
      resultSink: (body) => { bodies.push(body as unknown as Record<string, unknown>); },
    });
    expect(result.exitCode).toBe(0);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ phase: "kg-refresh", outcome: "success", snapshotCommit: "sha123" });
    expect(resultBodies(orchestrator)).toEqual([]);
  });

  it("an ordinary failure gives the sink one body and posts no callback", async () => {
    const orchestrator = runnerApi();
    const bodies: Array<Record<string, unknown>> = [];
    const result = await runKgRefresh({
      workspaceDir: tmpDir,
      stepsOverride: steps(makeStepModule({}, new KgSnapshotMissingError("no parts"))),
      reporter: { report: async () => undefined },
      fetchImpl: orchestrator.fetch,
      resultSink: (body) => { bodies.push(body as unknown as Record<string, unknown>); },
    });
    expect(result.exitCode).toBe(1);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ phase: "kg-refresh", outcome: "failure", failureCode: "KG_SNAPSHOT_MISSING" });
    expect(resultBodies(orchestrator)).toEqual([]);
  });

  it("a held refresh gives the sink one body with the held fields and posts no callback", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const orchestrator = runnerApi();
    const bodies: Array<Record<string, unknown>> = [];
    try {
      const result = await runKgRefresh({
        workspaceDir: tmpDir,
        stepsOverride: steps(makeStepModule({}, new KgSnapshotHeldError(
          "content regression detected — comment.nt: shrank",
          [{ part: "comment.nt", prev: "9995", new: "3793" }],
          21,
          "deadbeef",
          "kg-refresh/20260912T100000Z",
        ))),
        reporter: { report: async () => undefined },
        fetchImpl: orchestrator.fetch,
        resultSink: (body) => { bodies.push(body as unknown as Record<string, unknown>); },
      });
      expect(result.exitCode).toBe(1);
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toMatchObject({
        phase: "kg-refresh",
        outcome: "failure",
        failureCode: "KG_SNAPSHOT_HELD",
        guardVerdict: "held",
        snapshotPr: 21,
        snapshotCommit: "deadbeef",
        snapshotBranch: "kg-refresh/20260912T100000Z",
        partTable: [{ part: "comment.nt", prev: "9995", new: "3793" }],
      });
      expect(resultBodies(orchestrator)).toEqual([]);
    } finally {
      errSpy.mockRestore();
    }
  });
});

// ── GHA kg-refresh dispatch — runner_image resolution ────────────────────────
// Verifies that the KG refresh senders's GHA branch forwards runner_image using
// the same channel-policy helper as the implement dispatch path.
//
// the KG refresh senders is not exported (index.ts is the application entry
// point with side-effectful startup; it has no exports). The tests below cover
// two layers:
//   1. resolveRunnerImageForDispatch in isolation — ensures the helper returns
//      the right value for the three decision branches.
//   2. GHA dispatch contract — asserts the inputs forwarded to claude-implement.yml
//      (runner_phase, runner_image, runner_callback_url, run_config, run_token,
//      run_progress_token, job_timeout_minutes) and the absence of run_publication_token.

/** GitHub's contents API for the KG repo's `.ai-implement/image.yml`. */
function kgRepoImageYml(reply: Reply): FakeFetch {
  return fakeFetch({ "GET /repos/BuildDownAI/knowledge-graph-ai-implement/contents/.ai-implement/image.yml": reply });
}

const IMAGE_YML_ABSENT: Reply = { status: 404, json: { message: "Not Found" } };

describe("GHA kg-refresh dispatch — runner_image resolution via resolveRunnerImageForDispatch", () => {
  beforeEach(() => {
    __clearRepoImageCacheForTests();
  });

  it("includes runner_image when orchestrator image is explicitly pinned (runnerImageExplicit=true)", async () => {
    // No per-repo override — fetch returns 404
    const fetchImpl = kgRepoImageYml(IMAGE_YML_ABSENT).fetch;

    const result = await resolveRunnerImageForDispatch({
      owner: "BuildDownAI",
      repo: "knowledge-graph-ai-implement",
      token: "gh-tok",
      defaultImage: "ghcr.io/builddownai/ai-implement-runner:next",
      runnerImageExplicit: true,
      fetchImpl,
    });

    // Explicit orchestrator pin → image forwarded; KG repo needs no AI_IMPLEMENT_RUNNER_IMAGE
    expect(result).toBe("ghcr.io/builddownai/ai-implement-runner:next");
  });

  it("omits runner_image when orchestrator uses built-in default and KG repo has no override", async () => {
    // No per-repo override — fetch returns 404
    const fetchImpl = kgRepoImageYml(IMAGE_YML_ABSENT).fetch;

    const result = await resolveRunnerImageForDispatch({
      owner: "BuildDownAI",
      repo: "knowledge-graph-ai-implement",
      token: "gh-tok",
      defaultImage: "ghcr.io/builddownai/ai-implement-runner:latest",
      runnerImageExplicit: false,
      fetchImpl,
    });

    // No explicit pin, no per-repo override → undefined; workflow's own
    // AI_IMPLEMENT_RUNNER_IMAGE variable (or its built-in default) applies
    expect(result).toBeUndefined();
  });

  it("includes runner_image when KG repo has a per-repo .ai-implement/image.yml override", async () => {
    const fetchImpl = kgRepoImageYml(githubFile("image: ghcr.io/builddownai/custom-runner:sha-abc\n")).fetch;

    const result = await resolveRunnerImageForDispatch({
      owner: "BuildDownAI",
      repo: "knowledge-graph-ai-implement",
      token: "gh-tok",
      defaultImage: "ghcr.io/builddownai/ai-implement-runner:latest",
      runnerImageExplicit: false,
      fetchImpl,
    });

    // Per-repo override wins regardless of orchestrator flag
    expect(result).toBe("ghcr.io/builddownai/custom-runner:sha-abc");
  });

  it("GHA and Fly resolve the same image ref for the same orchestrator (parity)", async () => {
    // Both backends call resolveRunnerImageForDispatch — verify parity.
    const fetchImpl = kgRepoImageYml(IMAGE_YML_ABSENT).fetch;

    const opts = {
      owner: "BuildDownAI",
      repo: "knowledge-graph-ai-implement",
      token: "gh-tok",
      defaultImage: "ghcr.io/builddownai/ai-implement-runner:next",
      runnerImageExplicit: true,
      fetchImpl,
    };

    const ghaImage = await resolveRunnerImageForDispatch(opts);
    __clearRepoImageCacheForTests();
    const flyImage = await resolveRunnerImageForDispatch(opts);

    expect(ghaImage).toBe(flyImage);
    expect(ghaImage).toBe("ghcr.io/builddownai/ai-implement-runner:next");
  });
});

// ── GHA kg-refresh dispatch — inputs shape contract ───────────────────────────
// Exercise the production builder so these assertions track the actual request body.
function buildKgRefreshDispatchInputs(opts: Parameters<typeof buildKgRefreshGhaDispatchBody>[0]) {
  return buildKgRefreshGhaDispatchBody({ jobTimeoutMinutes: "240", ...opts });
}

describe("GHA kg-refresh dispatch — inputs shape contract", () => {
  it("runner_phase is omitted", () => {
    const inputs = buildKgRefreshDispatchInputs({ runConfig: "cfg", runToken: "tok", runProgressToken: "prog", runnerImage: undefined });
    expect(inputs).not.toHaveProperty("runner_phase");
  });

  it("job_timeout_minutes is '240' (not the implement default of 90)", () => {
    const inputs = buildKgRefreshDispatchInputs({ runConfig: "cfg", runToken: "tok", runProgressToken: "prog", runnerImage: undefined });
    expect(inputs.job_timeout_minutes).toBe("240");
    expect(inputs.job_timeout_minutes).not.toBe("90");
  });

  it("runner_image is included when runnerImage is set", () => {
    const inputs = buildKgRefreshDispatchInputs({ runConfig: "cfg", runToken: "tok", runProgressToken: "prog", runnerImage: "ghcr.io/org/runner:v1" });
    expect(inputs.runner_image).toBe("ghcr.io/org/runner:v1");
  });

  it("runner_image is omitted when runnerImage is undefined", () => {
    const inputs = buildKgRefreshDispatchInputs({ runConfig: "cfg", runToken: "tok", runProgressToken: "prog", runnerImage: undefined });
    expect("runner_image" in inputs).toBe(false);
  });

  it("runner_callback_url is omitted", () => {
    const inputs = buildKgRefreshDispatchInputs({ runConfig: "cfg", runToken: "tok", runProgressToken: "prog", runnerImage: undefined });
    expect(inputs).not.toHaveProperty("runner_callback_url");
  });

  it("run_publication_token is omitted when not supplied", () => {
    const inputs = buildKgRefreshDispatchInputs({ runConfig: "cfg", runToken: "tok", runProgressToken: "prog", runnerImage: undefined });
    expect("run_publication_token" in inputs).toBe(false);
  });

  it("core fields (run_config, run_token, run_progress_token) are always present", () => {
    const inputs = buildKgRefreshDispatchInputs({ runConfig: "b64cfg", runToken: "runtok", runProgressToken: "prog-tok", runnerImage: undefined });
    expect(inputs.run_config).toBe("b64cfg");
    expect(inputs.run_token).toBe("runtok");
    expect(inputs.run_progress_token).toBe("prog-tok");
  });

  it("runner_image included when image resolved from per-repo override (integration with resolveRunnerImageForDispatch)", async () => {
    __clearRepoImageCacheForTests();
    const fetchImpl = kgRepoImageYml(githubFile("image: ghcr.io/builddownai/custom-runner:sha-abc\n")).fetch;

    const runnerImage = await resolveRunnerImageForDispatch({
      owner: "BuildDownAI",
      repo: "knowledge-graph-ai-implement",
      token: "gh-tok",
      defaultImage: "ghcr.io/builddownai/ai-implement-runner:latest",
      runnerImageExplicit: false,
      fetchImpl,
    });

    const inputs = buildKgRefreshDispatchInputs({ runConfig: "cfg", runToken: "tok", runProgressToken: "prog", runnerImage });
    expect(inputs.runner_image).toBe("ghcr.io/builddownai/custom-runner:sha-abc");
    expect(inputs.run_progress_token).toBe("prog");
  });
});

// ── Implement dispatch byte-identity ─────────────────────────────────────────
// Implement dispatches also carry phase and callback URL only in the envelope.

describe("buildEnvelopeDispatchInputs — implement dispatch byte-identity", () => {
  it("implement dispatch inputs have no runner_phase key", () => {
    const inputs = buildEnvelopeDispatchInputs(makeMapping(), baseIssue, { runnerPhase: "implementation", runToken: "tok", retryPolicy: null });
    expect("runner_phase" in inputs).toBe(false);
  });

  it("implement dispatch inputs have no runner_callback_url key", () => {
    const inputs = buildEnvelopeDispatchInputs(makeMapping(), baseIssue, { runnerPhase: "implementation", runToken: "tok", retryPolicy: null });
    expect("runner_callback_url" in inputs).toBe(false);
  });
});

// ── Real-artifact entrypoint smoke test ───────────────────────────────────────
//
// Two-level testing strategy for the entrypoint→image handoff (AII-534):
//
// LEVEL 1 — source-level (this vitest test): runs `tsx kg-refresh-run.ts` as a
// subprocess. Catches import resolution failures in the dev environment and
// proves all transitive imports compile. The runKgRefresh tests above use
// stepsOverride, so they are blind to a missing module — this subprocess test is
// not.
//
// LEVEL 2 — real-artifact CI gate (.github/workflows/build-runner.yml "Smoke-test"
// step): runs `node /app/dist/pipeline/kg-refresh-run.js` inside the actual built
// session image via `docker run`. This is the gate that catches the AII-534 class
// of failure — a Fly machine booting a stale image that lacks the compiled file
// exits immediately with "Cannot find module" before any callback fires. The CI
// gate runs after every push to main/testing and blocks channel promotion when it
// fails, so no stale image can reach a Fly dispatch.
//
// The distinction matters: tsx never touches /app/dist; only the CI gate does.

describe("kg-refresh runner log level", () => {
  it("builds its executor from AI_IMPLEMENT_LOG_LEVEL through resolveLogLevel, like run-autonomous", () => {
    const src = readFileSync(join(fileURLToPath(new URL(".", import.meta.url)), "..", "pipeline", "kg-refresh-run.ts"), "utf8");
    expect(src).toContain("new ClaudeCliExecutor(workspaceDir, resolveLogLevel(process.env.AI_IMPLEMENT_LOG_LEVEL))");
    expect(src).not.toContain('new ClaudeCliExecutor(workspaceDir, "summary")');
  });
});

describe("pipeline/kg-refresh-run.ts module-load (entrypoint smoke test)", () => {
  it("exits with env validation error, not Cannot find module, when GITHUB_TOKEN is absent", () => {
    const workspaceRoot = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
    // Build subprocess env: keep PATH and HOME but strip tokens so the module
    // hits env validation before any network call.
    const env: NodeJS.ProcessEnv = { ...process.env };
    env["GITHUB_OWNER"] = "test-org";
    env["GITHUB_REPO"] = "test-repo";
    delete env["GITHUB_TOKEN"];
    delete env["GH_TOKEN"];
    // Prevent AI_IMPLEMENT_RUN_CONFIG from carrying a callbackUrl that could
    // cause a callback attempt before the env check fails.
    delete env["AI_IMPLEMENT_RUN_CONFIG"];
    // tsx keeps its cache under the OS temp directory (tsx-<uid>), so the child's goes to this test's.
    const childTmp = testDir("tsx-tmp");
    env["TMPDIR"] = childTmp;
    env["TEMP"] = childTmp;
    env["TMP"] = childTmp;

    const result = spawnSync(
      join(workspaceRoot, "node_modules/.bin/tsx"),
      [join(workspaceRoot, "src/pipeline/kg-refresh-run.ts")],
      {
        env,
        cwd: workspaceRoot,
        timeout: 20_000,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    const output = (result.stderr?.toString() ?? "") + (result.stdout?.toString() ?? "");
    // If any import in kg-refresh-run.ts cannot be resolved, tsx emits
    // "Cannot find module" or ERR_MODULE_NOT_FOUND before the process exits.
    // That error would surface here — proving the check catches the Fly boot failure.
    expect(output).not.toMatch(/Cannot find module|ERR_MODULE_NOT_FOUND/i);
    // Exits non-zero because GITHUB_TOKEN is absent (env validation in resolveKgRefreshInputs).
    expect(result.status).not.toBe(0);
  });
});

// ── readCodeRepoFromSourcesYml ────────────────────────────────────────────────

describe("readCodeRepoFromSourcesYml", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = testDir("kgcrepo");
  });
  it("returns null when sources.yml is absent", () => {
    expect(readCodeRepoFromSourcesYml(tmpDir)).toBeNull();
  });

  it("returns { slug } when code_repo string key is present", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "code_repo: BuildDownAI/AI-Implement\n");
    expect(readCodeRepoFromSourcesYml(tmpDir)).toEqual({ slug: "BuildDownAI/AI-Implement" });
  });

  it("returns null when code_repo key is absent", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "trackers:\n  - team: AII\n");
    expect(readCodeRepoFromSourcesYml(tmpDir)).toBeNull();
  });

  it("trims trailing comments from the code_repo value", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "code_repo: BuildDownAI/AI-Implement  # main code repo\n");
    expect(readCodeRepoFromSourcesYml(tmpDir)).toEqual({ slug: "BuildDownAI/AI-Implement" });
  });

  it("returns null for malformed YAML that lacks code_repo", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "[broken\n");
    expect(readCodeRepoFromSourcesYml(tmpDir)).toBeNull();
  });

  it("returns { slug } when code_repo is present alongside trackers block", () => {
    writeFileSync(join(tmpDir, "sources.yml"),
      "code_repo: org/my-repo\ntrackers:\n  - team: AII\n",
    );
    expect(readCodeRepoFromSourcesYml(tmpDir)).toEqual({ slug: "org/my-repo" });
  });

  it("returns null when code_repo value has no slash (not owner/repo format)", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "code_repo: justarepo\n");
    expect(readCodeRepoFromSourcesYml(tmpDir)).toBeNull();
  });

  it("returns null when code_repo value has a leading slash (empty owner)", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "code_repo: /repo\n");
    expect(readCodeRepoFromSourcesYml(tmpDir)).toBeNull();
  });

  // ── mapping form (code_repo: { slug: owner/name, ... }) ───────────────────

  const REAL_CODE_REPO_BLOCK = `\
code_repo:
  slug: BuildDownAI/AI-Implement        # GitHub owner/name
  path: ../AI-Implement                 # local clone for the git spine
  docs_url: https://docs.builddown.ai/latest/introduction
  doc_globs: []
`;

  it("returns { slug } from the real verbatim mapping form", () => {
    writeFileSync(join(tmpDir, "sources.yml"), REAL_CODE_REPO_BLOCK);
    expect(readCodeRepoFromSourcesYml(tmpDir)).toEqual({ slug: "BuildDownAI/AI-Implement" });
  });

  it("returns { slug } when code_repo is a mapping with only the slug key", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "code_repo:\n  slug: org/my-repo\n");
    expect(readCodeRepoFromSourcesYml(tmpDir)).toEqual({ slug: "org/my-repo" });
  });

  it("returns null when code_repo mapping has no slug key", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "code_repo:\n  path: ../repo\n");
    expect(readCodeRepoFromSourcesYml(tmpDir)).toBeNull();
  });

  it("returns null when code_repo mapping slug is not owner/repo format (no slash)", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "code_repo:\n  slug: justarepo\n");
    expect(readCodeRepoFromSourcesYml(tmpDir)).toBeNull();
  });

  it("strips trailing comment from slug line", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "code_repo:\n  slug: org/my-repo  # main repo\n");
    expect(readCodeRepoFromSourcesYml(tmpDir)).toEqual({ slug: "org/my-repo" });
  });

  it("returns { slug } when mapping form coexists with trackers block", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "code_repo:\n  slug: org/repo\ntrackers:\n  - team: AII\n",
    );
    expect(readCodeRepoFromSourcesYml(tmpDir)).toEqual({ slug: "org/repo" });
  });

  it("returns { slug } via regex fallback when YAML is malformed but mapping hint present", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "[broken\ncode_repo:\n  slug: org/repo\n");
    expect(readCodeRepoFromSourcesYml(tmpDir)).toEqual({ slug: "org/repo" });
  });

  it("returns null when code_repo mapping slug value is numeric (42)", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "code_repo:\n  slug: 42\n");
    expect(readCodeRepoFromSourcesYml(tmpDir)).toBeNull();
  });

  // ── branch field ───────────────────────────────────────────────────────────

  it("returns { slug, branch } when mapping form has branch key", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "code_repo:\n  slug: BuildDownAI/AI-Implement\n  branch: testing\n",
    );
    expect(readCodeRepoFromSourcesYml(tmpDir)).toEqual({ slug: "BuildDownAI/AI-Implement", branch: "testing" });
  });

  it("returns { slug } without branch when mapping form has no branch key", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "code_repo:\n  slug: BuildDownAI/AI-Implement\n");
    expect(readCodeRepoFromSourcesYml(tmpDir)).toEqual({ slug: "BuildDownAI/AI-Implement" });
  });

  it("trims whitespace from branch value", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "code_repo:\n  slug: org/repo\n  branch:  testing \n",
    );
    expect(readCodeRepoFromSourcesYml(tmpDir)).toEqual({ slug: "org/repo", branch: "testing" });
  });

  it("omits branch when branch value starts with a dash (would be misread as git flag)", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "code_repo:\n  slug: org/repo\n  branch: -f\n",
    );
    expect(readCodeRepoFromSourcesYml(tmpDir)).toEqual({ slug: "org/repo" });
  });

  it("omits branch when value starts with a flag-injection string", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "code_repo:\n  slug: org/repo\n  branch: \"--upload-pack=x\"\n",
    );
    expect(readCodeRepoFromSourcesYml(tmpDir)).toEqual({ slug: "org/repo" });
  });

  it("omits branch when value contains '..'", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "code_repo:\n  slug: org/repo\n  branch: \"main..evil\"\n",
    );
    expect(readCodeRepoFromSourcesYml(tmpDir)).toEqual({ slug: "org/repo" });
  });

  it("omits branch when value has internal whitespace", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "code_repo:\n  slug: org/repo\n  branch: \"main evil\"\n",
    );
    expect(readCodeRepoFromSourcesYml(tmpDir)).toEqual({ slug: "org/repo" });
  });

  it("omits branch when value contains ':' (would form a two-sided refspec)", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "code_repo:\n  slug: org/repo\n  branch: \"main:refs/heads/other\"\n",
    );
    expect(readCodeRepoFromSourcesYml(tmpDir)).toEqual({ slug: "org/repo" });
  });

  it("accepts a branch containing a hyphen mid-string", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "code_repo:\n  slug: org/repo\n  branch: feature-branch\n",
    );
    expect(readCodeRepoFromSourcesYml(tmpDir)).toEqual({ slug: "org/repo", branch: "feature-branch" });
  });

  it("returns { slug } without branch via regex fallback (branch not captured by regex)", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "[broken\ncode_repo:\n  slug: org/repo\n  branch: testing\n",
    );
    expect(readCodeRepoFromSourcesYml(tmpDir)).toEqual({ slug: "org/repo" });
  });

  it("string form never carries a branch", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "code_repo: org/repo\n");
    expect(readCodeRepoFromSourcesYml(tmpDir)).toEqual({ slug: "org/repo" });
  });
});

// ── readBaseRepoFromSourcesYml (AII-598) ──────────────────────────────────────

describe("readBaseRepoFromSourcesYml", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = testDir("kgbrepo");
  });
  it("returns the default when sources.yml is absent", () => {
    expect(readBaseRepoFromSourcesYml(tmpDir)).toEqual({ slug: DEFAULT_BASE_REPO });
  });

  it("returns the default when base_repo key is absent", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "code_repo: org/my-repo\ntrackers:\n  - team: AII\n");
    expect(readBaseRepoFromSourcesYml(tmpDir)).toEqual({ slug: DEFAULT_BASE_REPO });
  });

  it("parses the string form: base_repo: SomeOrg/some-base", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "base_repo: SomeOrg/some-base\n");
    expect(readBaseRepoFromSourcesYml(tmpDir)).toEqual({ slug: "SomeOrg/some-base" });
  });

  it("parses the mapping form: base_repo:\\n  slug: SomeOrg/some-base", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "base_repo:\n  slug: SomeOrg/some-base\n");
    expect(readBaseRepoFromSourcesYml(tmpDir)).toEqual({ slug: "SomeOrg/some-base" });
  });

  it("parses branch from the mapping form", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "base_repo:\n  slug: SomeOrg/some-base\n  branch: testing\n");
    expect(readBaseRepoFromSourcesYml(tmpDir)).toEqual({ slug: "SomeOrg/some-base", branch: "testing" });
  });

  it("falls back to the default when malformed YAML lacks a usable base_repo", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "[broken\n");
    expect(readBaseRepoFromSourcesYml(tmpDir)).toEqual({ slug: DEFAULT_BASE_REPO });
  });

  it("falls back to the default when base_repo has an unexpected shape (array)", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "base_repo:\n  - 1\n  - 2\n");
    expect(readBaseRepoFromSourcesYml(tmpDir)).toEqual({ slug: DEFAULT_BASE_REPO });
  });

  it("falls back to the default when base_repo value has no slash (not owner/repo format)", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "base_repo: justarepo\n");
    expect(readBaseRepoFromSourcesYml(tmpDir)).toEqual({ slug: DEFAULT_BASE_REPO });
  });

  it("falls back to the default when base_repo mapping has no slug key", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "base_repo:\n  path: ../base\n");
    expect(readBaseRepoFromSourcesYml(tmpDir)).toEqual({ slug: DEFAULT_BASE_REPO });
  });

  it("coexists with code_repo and secondary_repos", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "code_repo: org/my-repo\nbase_repo: SomeOrg/some-base\nsecondary_repos:\n  - slug: org/side-repo\n",
    );
    expect(readBaseRepoFromSourcesYml(tmpDir)).toEqual({ slug: "SomeOrg/some-base" });
    expect(readCodeRepoFromSourcesYml(tmpDir)).toEqual({ slug: "org/my-repo" });
  });
});

// ── readSecondaryReposFromSourcesYml ─────────────────────────────────────────

const REAL_SECONDARY_REPOS_BLOCK = `\
secondary_repos:
  - slug: BuildDownAI/bd-knowledge-graph-base
  - slug: BuildDownAI/docs
  - slug: BuildDownAI/skills
`;

describe("readSecondaryReposFromSourcesYml", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = testDir("kgsec");
  });
  it("returns [] when sources.yml is absent", () => {
    expect(readSecondaryReposFromSourcesYml(tmpDir)).toEqual([]);
  });

  it("returns [] when sources.yml has no secondary_repos key", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "code_repo: org/repo\ntrackers:\n  - team: AII\n");
    expect(readSecondaryReposFromSourcesYml(tmpDir)).toEqual([]);
  });

  it("returns [] when secondary_repos is an empty list", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "secondary_repos: []\n");
    expect(readSecondaryReposFromSourcesYml(tmpDir)).toEqual([]);
  });

  it("filters out entries without slug", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "secondary_repos:\n  - name: foo\n  - slug: org/bar\n",
    );
    expect(readSecondaryReposFromSourcesYml(tmpDir)).toEqual([{ slug: "org/bar" }]);
  });

  it("filters out string-only (non-object) entries", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "secondary_repos:\n  - just-a-string\n  - slug: org/bar\n",
    );
    expect(readSecondaryReposFromSourcesYml(tmpDir)).toEqual([{ slug: "org/bar" }]);
  });

  it("returns three entries from the real verbatim secondary_repos block", () => {
    writeFileSync(join(tmpDir, "sources.yml"), REAL_SECONDARY_REPOS_BLOCK);
    expect(readSecondaryReposFromSourcesYml(tmpDir)).toEqual([
      { slug: "BuildDownAI/bd-knowledge-graph-base" },
      { slug: "BuildDownAI/docs" },
      { slug: "BuildDownAI/skills" },
    ]);
  });

  it("returns [] for malformed YAML", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "[broken yaml\n");
    expect(readSecondaryReposFromSourcesYml(tmpDir)).toEqual([]);
  });

  it("filters out slugs that are not owner/repo format (no slash)", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "secondary_repos:\n  - slug: justarepo\n  - slug: org/valid\n",
    );
    expect(readSecondaryReposFromSourcesYml(tmpDir)).toEqual([{ slug: "org/valid" }]);
  });

  it("filters out slugs with spaces", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "secondary_repos:\n  - slug: org/with spaces\n  - slug: org/valid\n",
    );
    expect(readSecondaryReposFromSourcesYml(tmpDir)).toEqual([{ slug: "org/valid" }]);
  });

  it("returns [] when secondary_repos exists but all entries lack valid slugs", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "secondary_repos:\n  - name: foo\n  - name: bar\n",
    );
    expect(readSecondaryReposFromSourcesYml(tmpDir)).toEqual([]);
  });

  it("coexists with code_repo and trackers blocks", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "code_repo: org/main\ntrackers:\n  - team: AII\nsecondary_repos:\n  - slug: org/extra\n",
    );
    expect(readSecondaryReposFromSourcesYml(tmpDir)).toEqual([{ slug: "org/extra" }]);
  });

  it("returns branch when secondary_repos entry has a branch key", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "secondary_repos:\n  - slug: BuildDownAI/skills\n    branch: testing\n  - slug: BuildDownAI/docs\n",
    );
    expect(readSecondaryReposFromSourcesYml(tmpDir)).toEqual([
      { slug: "BuildDownAI/skills", branch: "testing" },
      { slug: "BuildDownAI/docs" },
    ]);
  });

  it("trims branch value and returns trimmed string", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "secondary_repos:\n  - slug: BuildDownAI/skills\n    branch: \"  testing  \"\n",
    );
    const result = readSecondaryReposFromSourcesYml(tmpDir);
    expect(result[0].branch).toBe("testing");
  });

  it("omits branch when value is an empty string", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "secondary_repos:\n  - slug: BuildDownAI/skills\n    branch: \"\"\n",
    );
    const result = readSecondaryReposFromSourcesYml(tmpDir);
    expect(result[0]).not.toHaveProperty("branch");
  });

  it("omits branch when branch key is absent from entry", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "secondary_repos:\n  - slug: BuildDownAI/skills\n",
    );
    const result = readSecondaryReposFromSourcesYml(tmpDir);
    expect(result[0]).not.toHaveProperty("branch");
  });

  it("omits branch when value starts with dash (flag-injection guard)", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "secondary_repos:\n  - slug: BuildDownAI/skills\n    branch: \"--upload-pack=evil\"\n",
    );
    const result = readSecondaryReposFromSourcesYml(tmpDir);
    expect(result[0]).not.toHaveProperty("branch");
  });

  it("omits branch when value starts with a flag-injection string", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "secondary_repos:\n  - slug: BuildDownAI/skills\n    branch: \"--upload-pack=x\"\n",
    );
    const result = readSecondaryReposFromSourcesYml(tmpDir);
    expect(result[0]).not.toHaveProperty("branch");
  });

  it("omits branch when value contains '..'", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "secondary_repos:\n  - slug: BuildDownAI/skills\n    branch: \"main..evil\"\n",
    );
    const result = readSecondaryReposFromSourcesYml(tmpDir);
    expect(result[0]).not.toHaveProperty("branch");
  });

  it("omits branch when value has internal whitespace", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "secondary_repos:\n  - slug: BuildDownAI/skills\n    branch: \"main evil\"\n",
    );
    const result = readSecondaryReposFromSourcesYml(tmpDir);
    expect(result[0]).not.toHaveProperty("branch");
  });

  it("omits branch when value contains ':' (would form a two-sided refspec)", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "secondary_repos:\n  - slug: BuildDownAI/skills\n    branch: \"main:refs/heads/other\"\n",
    );
    const result = readSecondaryReposFromSourcesYml(tmpDir);
    expect(result[0]).not.toHaveProperty("branch");
  });

  it("accepts a branch containing a hyphen mid-string", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "secondary_repos:\n  - slug: BuildDownAI/skills\n    branch: feature-branch\n",
    );
    const result = readSecondaryReposFromSourcesYml(tmpDir);
    expect(result[0]).toEqual({ slug: "BuildDownAI/skills", branch: "feature-branch" });
  });
});


// ── applyWiring for clone-secondary-repos ────────────────────────────────────

const KG_REFRESH_WITH_SECONDARY_YAML = `id: kg-refresh
steps:
  - id: clone
    type: clone
  - id: dependency-auth
    type: custom
    moduleId: dependency-auth
  - id: clone-code-repo
    type: clone
  - id: clone-secondary-repos
    type: clone
  - id: kg-tracker-data
    type: custom
    moduleId: kg-tracker-data
  - id: kg-ingest
    type: custom
    moduleId: kg-ingest
  - id: kg-snapshot-push
    type: custom
    moduleId: kg-snapshot-push
`;

describe("applyWiring for clone-secondary-repos", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = testDir("kgsecwire");
  });
  it("skip returns true when dependency-auth was not acquired", () => {
    writeFileSync(join(tmpDir, "sources.yml"), REAL_SECONDARY_REPOS_BLOCK);
    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_REFRESH_WITH_SECONDARY_YAML,
    });
    const step = pipeline.steps.find((s) => s.id === "clone-secondary-repos");
    expect(step).toBeDefined();

    const ctx = makeContext();
    ctx.setOutputs("clone", { workspaceDir: tmpDir });
    ctx.setOutputs("dependency-auth", { acquired: false });
    expect(step!.skip!(ctx)).toBe("dependency-auth did not acquire a token");
  });

  it("skip returns true when dependency-auth never ran (no outputs)", () => {
    writeFileSync(join(tmpDir, "sources.yml"), REAL_SECONDARY_REPOS_BLOCK);
    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_REFRESH_WITH_SECONDARY_YAML,
    });
    const step = pipeline.steps.find((s) => s.id === "clone-secondary-repos");
    expect(step).toBeDefined();

    const ctx = makeContext();
    ctx.setOutputs("clone", { workspaceDir: tmpDir });
    // dependency-auth outputs not set
    expect(step!.skip!(ctx)).toBe("dependency-auth did not acquire a token");
  });

  it("skip returns false when dependency-auth acquired and secondary_repos present", () => {
    writeFileSync(join(tmpDir, "sources.yml"), REAL_SECONDARY_REPOS_BLOCK);
    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_REFRESH_WITH_SECONDARY_YAML,
    });
    const step = pipeline.steps.find((s) => s.id === "clone-secondary-repos");
    expect(step).toBeDefined();

    const ctx = makeContext();
    ctx.setOutputs("clone", { workspaceDir: tmpDir });
    ctx.setOutputs("dependency-auth", { acquired: true });
    expect(step!.skip!(ctx)).toBe(false);
  });

  it("skip returns true and warns when dependency-auth acquired but no secondary_repos", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "code_repo: org/repo\n");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_REFRESH_WITH_SECONDARY_YAML,
    });
    const step = pipeline.steps.find((s) => s.id === "clone-secondary-repos");
    expect(step).toBeDefined();

    const ctx = makeContext();
    ctx.setOutputs("clone", { workspaceDir: tmpDir });
    ctx.setOutputs("dependency-auth", { acquired: true });
    expect(step!.skip!(ctx)).toBe("no secondary_repos configured in sources.yml");
    expect(warnSpy).toHaveBeenCalledWith(
      "[clone-secondary-repos] no secondary_repos in sources.yml — skipping",
    );
    warnSpy.mockRestore();
  });

  it("inputs include workspaceDir and targets array from clone outputs + sources.yml", () => {
    writeFileSync(join(tmpDir, "sources.yml"), REAL_SECONDARY_REPOS_BLOCK);
    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_REFRESH_WITH_SECONDARY_YAML,
    });
    const step = pipeline.steps.find((s) => s.id === "clone-secondary-repos");
    expect(step).toBeDefined();

    const ctx = makeContext();
    ctx.setOutputs("clone", { workspaceDir: tmpDir });
    const inputs = ctx.resolveInputs(step!.inputs);
    expect(inputs.workspaceDir).toBe(tmpDir);
    const targets = inputs.targets as Array<{ repoOwner: string; repoRepo: string; targetDir: string }>;
    expect(Array.isArray(targets)).toBe(true);
    expect(targets).toHaveLength(3);
    expect(targets[0].repoOwner).toBe("BuildDownAI");
    expect(targets[0].repoRepo).toBe("bd-knowledge-graph-base");
    expect(targets[0].targetDir).toBe(join("repos", "bd-knowledge-graph-base"));
    expect(targets[1].targetDir).toBe(join("repos", "docs"));
    expect(targets[2].targetDir).toBe(join("repos", "skills"));
  });

  it("clone-secondary-repos step has type clone and no moduleId", () => {
    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml");
    const step = pipeline.steps.find((s) => s.id === "clone-secondary-repos");
    expect(step?.type).toBe("clone");
    expect(step?.moduleId).toBeUndefined();
  });

  it("inputs include branch on targets when sources.yml declares branch for a secondary repo", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "secondary_repos:\n  - slug: BuildDownAI/skills\n    branch: testing\n  - slug: BuildDownAI/docs\n",
    );
    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_REFRESH_WITH_SECONDARY_YAML,
    });
    const step = pipeline.steps.find((s) => s.id === "clone-secondary-repos");
    expect(step).toBeDefined();

    const ctx = makeContext();
    ctx.setOutputs("clone", { workspaceDir: tmpDir });
    const inputs = ctx.resolveInputs(step!.inputs);
    const targets = inputs.targets as Array<{ repoOwner: string; repoRepo: string; targetDir: string; branch?: string }>;
    expect(targets).toHaveLength(2);
    expect(targets[0].branch).toBe("testing");
    expect(targets[1]).not.toHaveProperty("branch");
  });

  it("inputs include depth: 'full' when clone-secondary-repos step declares depth: full", () => {
    const KG_WITH_DEPTH_YAML = `id: kg-refresh
steps:
  - id: clone
    type: clone
  - id: dependency-auth
    type: custom
    moduleId: dependency-auth
  - id: clone-secondary-repos
    type: clone
    depth: full
  - id: kg-snapshot-push
    type: custom
    moduleId: kg-snapshot-push
`;
    writeFileSync(join(tmpDir, "sources.yml"), REAL_SECONDARY_REPOS_BLOCK);
    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_WITH_DEPTH_YAML,
    });
    const step = pipeline.steps.find((s) => s.id === "clone-secondary-repos");
    expect(step).toBeDefined();

    const ctx = makeContext();
    ctx.setOutputs("clone", { workspaceDir: tmpDir });
    const inputs = ctx.resolveInputs(step!.inputs);
    expect(inputs.depth).toBe("full");
  });

  it("inputs have depth: undefined when clone-secondary-repos step omits depth", () => {
    writeFileSync(join(tmpDir, "sources.yml"), REAL_SECONDARY_REPOS_BLOCK);
    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_REFRESH_WITH_SECONDARY_YAML,
    });
    const step = pipeline.steps.find((s) => s.id === "clone-secondary-repos");
    expect(step).toBeDefined();

    const ctx = makeContext();
    ctx.setOutputs("clone", { workspaceDir: tmpDir });
    const inputs = ctx.resolveInputs(step!.inputs);
    expect(inputs.depth).toBeUndefined();
  });

  it("clone step in kg-refresh.yml declares depth: full and loader preserves it", () => {
    const KG_WITH_CLONE_DEPTH_YAML = `id: kg-refresh
steps:
  - id: clone
    type: clone
    depth: full
  - id: kg-snapshot-push
    type: custom
    moduleId: kg-snapshot-push
`;
    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_WITH_CLONE_DEPTH_YAML,
    });
    const step = pipeline.steps.find((s) => s.id === "clone");
    expect(step).toBeDefined();
    // Verify depth is spread onto the StepDefinition
    expect((step as unknown as Record<string, unknown>).depth).toBe("full");
    // Verify depth is forwarded through the inputs function so clone.ts actually receives it
    const ctx = makeContext();
    const inputs = ctx.resolveInputs(step!.inputs);
    expect(inputs.depth).toBe("full");
  });
});

// ── kgIngestStep — --repos-root flag ─────────────────────────────────────────

describe("kgIngestStep — --repos-root flag", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = testDir("kgingest-repos");
  });
  it("includes --repos-root in ingest args when reposRootDir is provided", async () => {
    const capturedArgs: string[][] = [];
    const spawnImpl = (cmd: string, args: string[]) => {
      capturedArgs.push([cmd, ...args]);
      return makeFakeProcess(0, ['{"quads":10,"vectors":0,"docPages":0,"durationSec":1}']) as unknown as ChildProcess;
    };

    await kgIngestStep.run(
      makeContext(),
      {
        workspaceDir: tmpDir,
        codeRepoDir: "/ws/code-repo",
        reposRootDir: "/ws/repos",
        spawnImpl,
        writeFileSyncImpl: () => undefined,
        mkdirSyncImpl: () => undefined,
        existsSyncImpl: (p) => p === join(tmpDir, "kg_ingest"),
        readdirSyncImpl: () => [],
        readFileSyncImpl: () => "",
      },
      noopReporter,
    );

    // capturedArgs[2] is the ingest subprocess (0=venv, 1=pip, 2=ingest)
    const ingestArgs = capturedArgs[2];
    expect(ingestArgs).toContain("--repos-root");
    const idx = ingestArgs.indexOf("--repos-root");
    expect(ingestArgs[idx + 1]).toBe("/ws/repos");
  });

  it("omits --repos-root when reposRootDir is absent", async () => {
    const capturedArgs: string[][] = [];
    const spawnImpl = (cmd: string, args: string[]) => {
      capturedArgs.push([cmd, ...args]);
      return makeFakeProcess(0, ['{"quads":10,"vectors":0,"docPages":0,"durationSec":1}']) as unknown as ChildProcess;
    };

    await kgIngestStep.run(
      makeContext(),
      {
        workspaceDir: tmpDir,
        codeRepoDir: "/ws/code-repo",
        // reposRootDir deliberately absent
        spawnImpl,
        writeFileSyncImpl: () => undefined,
        mkdirSyncImpl: () => undefined,
        existsSyncImpl: (p) => p === join(tmpDir, "kg_ingest"),
        readdirSyncImpl: () => [],
        readFileSyncImpl: () => "",
      },
      noopReporter,
    );

    const ingestArgs = capturedArgs[2];
    expect(ingestArgs).not.toContain("--repos-root");
  });
});

// ── dependencyTokenScope round-trip in kg-refresh RunConfigV1 ─────────────────

describe("RunConfigV1 kg-refresh — dependencyTokenScope field", () => {
  it("encodes and decodes dependencyTokenScope installation", () => {
    const encoded = encodeRunConfig({
      v: 1,
      issue: baseIssue,
      runnerPhase: "kg-refresh",
      dependencyTokenScope: "installation",
    });
    const decoded = decodeRunConfig(encoded);
    expect(decoded.dependencyTokenScope).toBe("installation");
  });

  it("dependencyTokenScope is absent when not provided", () => {
    const encoded = encodeRunConfig({ v: 1, issue: baseIssue, runnerPhase: "kg-refresh" });
    const decoded = decodeRunConfig(encoded);
    expect(decoded.dependencyTokenScope).toBeUndefined();
  });

  it("dependencyTokenScope and kgSourceRepo both survive pickKnownKeys", () => {
    const encoded = encodeRunConfig({
      v: 1,
      issue: baseIssue,
      runnerPhase: "kg-refresh",
      kgSourceRepo: "BuildDownAI/knowledge-graph-ai-implement",
      dependencyTokenScope: "installation",
    });
    const decoded = decodeRunConfig(encoded);
    expect(decoded.kgSourceRepo).toBe("BuildDownAI/knowledge-graph-ai-implement");
    expect(decoded.dependencyTokenScope).toBe("installation");
  });
});

// ── kg-refresh pipeline step order (real pipelines/kg-refresh.yml) ────────────

describe("kg-refresh pipeline definition step order", () => {
  it("includes dependency-auth, clone-code-repo, clone-secondary-repos, and kg-ingest in correct position", () => {
    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml");
    const ids = pipeline.steps.map((s) => s.id);
    expect(ids).toEqual([
      "clone",
      "kg-scope-reconcile",
      "dependency-auth",
      "clone-code-repo",
      "clone-secondary-repos",
      "kg-tracker-data",
      "kg-ingest",
      "kg-snapshot-push",
    ]);
  });

  it("clone-code-repo step has type clone", () => {
    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml");
    const step = pipeline.steps.find((s) => s.id === "clone-code-repo");
    expect(step?.type).toBe("clone");
  });

  it("dependency-auth step has type custom and moduleId dependency-auth", () => {
    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml");
    const step = pipeline.steps.find((s) => s.id === "dependency-auth");
    expect(step?.type).toBe("custom");
    expect(step?.moduleId).toBe("dependency-auth");
  });
});

// ── clone-code-repo wiring (applyWiring) ─────────────────────────────────────

const KG_REFRESH_FULL_PIPELINE_YAML = `id: kg-refresh
steps:
  - id: clone
    type: clone
  - id: dependency-auth
    type: custom
    moduleId: dependency-auth
  - id: clone-code-repo
    type: clone
  - id: kg-tracker-data
    type: custom
    moduleId: kg-tracker-data
  - id: kg-snapshot-push
    type: custom
    moduleId: kg-snapshot-push
`;

describe("applyWiring for clone-code-repo", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = testDir("kgwire");
  });
  it("skip returns true when sources.yml has no code_repo", () => {
    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_REFRESH_FULL_PIPELINE_YAML,
    });
    const step = pipeline.steps.find((s) => s.id === "clone-code-repo");
    expect(step).toBeDefined();

    const ctx = makeContext();
    ctx.setOutputs("clone", { workspaceDir: tmpDir });
    // No sources.yml in tmpDir → skip
    expect(step!.skip!(ctx)).toBe("no code_repo configured in sources.yml");
  });

  it("skip returns false when sources.yml declares code_repo and dependency-auth acquired", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "code_repo: BuildDownAI/AI-Implement\n");

    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_REFRESH_FULL_PIPELINE_YAML,
    });
    const step = pipeline.steps.find((s) => s.id === "clone-code-repo");
    expect(step).toBeDefined();

    const ctx = makeContext();
    ctx.setOutputs("clone", { workspaceDir: tmpDir });
    ctx.setOutputs("dependency-auth", { acquired: true });
    expect(step!.skip!(ctx)).toBe(false);
  });

  it("skip returns true when dependency-auth acquired=false even with code_repo present", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "code_repo: BuildDownAI/AI-Implement\n");

    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_REFRESH_FULL_PIPELINE_YAML,
    });
    const step = pipeline.steps.find((s) => s.id === "clone-code-repo");
    expect(step).toBeDefined();

    const ctx = makeContext();
    ctx.setOutputs("clone", { workspaceDir: tmpDir });
    ctx.setOutputs("dependency-auth", { acquired: false });
    expect(step!.skip!(ctx)).toBe("dependency-auth did not acquire a token");
  });

  it("skip returns true when dependency-auth never ran (no outputs) even with code_repo present", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "code_repo: BuildDownAI/AI-Implement\n");

    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_REFRESH_FULL_PIPELINE_YAML,
    });
    const step = pipeline.steps.find((s) => s.id === "clone-code-repo");
    expect(step).toBeDefined();

    const ctx = makeContext();
    ctx.setOutputs("clone", { workspaceDir: tmpDir });
    // dependency-auth outputs deliberately not set (simulates no scope / missing progress token)
    expect(step!.skip!(ctx)).toBe("dependency-auth did not acquire a token");
  });

  it("inputs include repoOwner, repoRepo, targetDir and empty githubToken", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "code_repo: BuildDownAI/AI-Implement\n");

    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_REFRESH_FULL_PIPELINE_YAML,
    });
    const step = pipeline.steps.find((s) => s.id === "clone-code-repo");
    expect(step).toBeDefined();

    const ctx = makeContext();
    ctx.setOutputs("clone", { workspaceDir: tmpDir });
    const inputs = ctx.resolveInputs(step!.inputs);

    expect(inputs.repoOwner).toBe("BuildDownAI");
    expect(inputs.repoRepo).toBe("AI-Implement");
    expect(inputs.targetDir).toBe("code-repo");
    expect(inputs.githubToken).toBe("");
    expect(inputs.workspaceDir).toBe(tmpDir);
  });

  it("emits console.warn when sources.yml has no code_repo and skip returns true", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
        existsSyncImpl: () => false,
        readFileSyncImpl: () => KG_REFRESH_FULL_PIPELINE_YAML,
      });
      const step = pipeline.steps.find((s) => s.id === "clone-code-repo");
      expect(step).toBeDefined();

      const ctx = makeContext();
      ctx.setOutputs("clone", { workspaceDir: tmpDir });
      // tmpDir has no sources.yml
      expect(step!.skip!(ctx)).toBe("no code_repo configured in sources.yml");
      expect(warnSpy).toHaveBeenCalledWith(
        "[clone-code-repo] sources.yml has no code_repo.slug — skipping",
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("does not emit console.warn when sources.yml has mapping-form code_repo and dependency-auth acquired", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "code_repo:\n  slug: BuildDownAI/AI-Implement\n",
    );
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
        existsSyncImpl: () => false,
        readFileSyncImpl: () => KG_REFRESH_FULL_PIPELINE_YAML,
      });
      const step = pipeline.steps.find((s) => s.id === "clone-code-repo");
      expect(step).toBeDefined();

      const ctx = makeContext();
      ctx.setOutputs("clone", { workspaceDir: tmpDir });
      ctx.setOutputs("dependency-auth", { acquired: true });
      expect(step!.skip!(ctx)).toBe(false);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("skip returns false when sources.yml uses mapping form and dependency-auth acquired", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "code_repo:\n  slug: BuildDownAI/AI-Implement\n  path: ../AI-Implement\n",
    );

    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_REFRESH_FULL_PIPELINE_YAML,
    });
    const step = pipeline.steps.find((s) => s.id === "clone-code-repo");
    expect(step).toBeDefined();

    const ctx = makeContext();
    ctx.setOutputs("clone", { workspaceDir: tmpDir });
    ctx.setOutputs("dependency-auth", { acquired: true });
    expect(step!.skip!(ctx)).toBe(false);
  });

  it("inputs resolve repoOwner and repoRepo from mapping-form code_repo.slug", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "code_repo:\n  slug: BuildDownAI/AI-Implement\n  path: ../AI-Implement\n",
    );

    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_REFRESH_FULL_PIPELINE_YAML,
    });
    const step = pipeline.steps.find((s) => s.id === "clone-code-repo");
    expect(step).toBeDefined();

    const ctx = makeContext();
    ctx.setOutputs("clone", { workspaceDir: tmpDir });
    const inputs = ctx.resolveInputs(step!.inputs);

    expect(inputs.repoOwner).toBe("BuildDownAI");
    expect(inputs.repoRepo).toBe("AI-Implement");
  });

  it("inputs include depth: 'full' when YAML step declares depth: full", () => {
    const yamlWithDepth = `id: kg-refresh
steps:
  - id: clone
    type: clone
  - id: dependency-auth
    type: custom
    moduleId: dependency-auth
  - id: clone-code-repo
    type: clone
    depth: full
  - id: kg-tracker-data
    type: custom
    moduleId: kg-tracker-data
  - id: kg-snapshot-push
    type: custom
    moduleId: kg-snapshot-push
`;
    writeFileSync(join(tmpDir, "sources.yml"), "code_repo: BuildDownAI/AI-Implement\n");

    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => yamlWithDepth,
    });
    const step = pipeline.steps.find((s) => s.id === "clone-code-repo");
    expect(step).toBeDefined();

    const ctx = makeContext();
    ctx.setOutputs("clone", { workspaceDir: tmpDir });
    const inputs = ctx.resolveInputs(step!.inputs);

    expect(inputs.depth).toBe("full");
  });

  it("inputs include depth: undefined when YAML step has no depth field", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "code_repo: BuildDownAI/AI-Implement\n");

    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_REFRESH_FULL_PIPELINE_YAML,
    });
    const step = pipeline.steps.find((s) => s.id === "clone-code-repo");
    expect(step).toBeDefined();

    const ctx = makeContext();
    ctx.setOutputs("clone", { workspaceDir: tmpDir });
    const inputs = ctx.resolveInputs(step!.inputs);

    expect(inputs.depth).toBeUndefined();
  });

  it("inputs carry branch from mapping-form code_repo.branch", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "code_repo:\n  slug: BuildDownAI/AI-Implement\n  branch: testing\n",
    );

    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_REFRESH_FULL_PIPELINE_YAML,
    });
    const step = pipeline.steps.find((s) => s.id === "clone-code-repo");
    expect(step).toBeDefined();

    const ctx = makeContext();
    ctx.setOutputs("clone", { workspaceDir: tmpDir });
    const inputs = ctx.resolveInputs(step!.inputs);

    expect(inputs.branch).toBe("testing");
    expect(inputs.repoOwner).toBe("BuildDownAI");
    expect(inputs.repoRepo).toBe("AI-Implement");
  });

  it("inputs carry branch: '' when mapping-form code_repo has no branch field", () => {
    writeFileSync(
      join(tmpDir, "sources.yml"),
      "code_repo:\n  slug: BuildDownAI/AI-Implement\n",
    );

    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_REFRESH_FULL_PIPELINE_YAML,
    });
    const step = pipeline.steps.find((s) => s.id === "clone-code-repo");
    expect(step).toBeDefined();

    const ctx = makeContext();
    ctx.setOutputs("clone", { workspaceDir: tmpDir });
    const inputs = ctx.resolveInputs(step!.inputs);

    expect(inputs.branch).toBe("");
  });

  it("inputs carry branch: '' for string-form code_repo (no branch in string form)", () => {
    writeFileSync(join(tmpDir, "sources.yml"), "code_repo: BuildDownAI/AI-Implement\n");

    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => KG_REFRESH_FULL_PIPELINE_YAML,
    });
    const step = pipeline.steps.find((s) => s.id === "clone-code-repo");
    expect(step).toBeDefined();

    const ctx = makeContext();
    ctx.setOutputs("clone", { workspaceDir: tmpDir });
    const inputs = ctx.resolveInputs(step!.inputs);

    expect(inputs.branch).toBe("");
  });
});

// ── dependency-auth step registered and dependencyTokenScope threaded ─────────

describe("runKgRefresh — dependency-auth step and dependencyTokenScope", () => {
  let tmpDir: string;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    tmpDir = testDir("kgdep");
    originalEnv = { ...process.env };
    process.env.GITHUB_OWNER = "org";
    process.env.GITHUB_REPO = "kg-repo";
    process.env.GITHUB_TOKEN = "tok";
    process.env.GITHUB_DEFAULT_BRANCH = "main";
    process.env.WORKSPACE_DIR = tmpDir;
  });

  afterEach(() => {
    for (const k of ["GITHUB_OWNER", "GITHUB_REPO", "GITHUB_TOKEN", "GITHUB_DEFAULT_BRANCH", "WORKSPACE_DIR", "AI_IMPLEMENT_RUN_CONFIG"]) {
      if (originalEnv[k] === undefined) delete process.env[k];
      else process.env[k] = originalEnv[k];
    }
  });

  it("dependency-auth step override is called when dependencyTokenScope is set in run_config", async () => {
    process.env.AI_IMPLEMENT_RUN_CONFIG = dispatchedRunConfig({ dependencyTokenScope: "installation" });

    let depAuthCalled = false;
    const capturingDepAuth: StepModule = {
      run: async () => {
        depAuthCalled = true;
        return { acquired: false, expiresAt: null };
      },
    };

    await runKgRefresh({
      workspaceDir: tmpDir,
      stepsOverride: {
        clone: makeStepModule({ workspaceDir: tmpDir, repoOwner: "org", repoRepo: "kg-repo", githubToken: "tok", clonedRef: "abc" }),
        dependencyAuth: capturingDepAuth,
        kgIngest: makeStepModule({ statsFile: null }),
        kgSnapshotPush: makeStepModule({ snapshotPushed: true, commitSha: "sha123" }),
      },
      reporter: { report: async () => undefined },
    });

    expect(depAuthCalled).toBe(true);
  });

  it("dependencyTokenScope from run_config is threaded into pipeline context", async () => {
    process.env.AI_IMPLEMENT_RUN_CONFIG = dispatchedRunConfig({ dependencyTokenScope: "installation" });

    let capturedScope: unknown;
    const capturingDepAuth: StepModule = {
      run: async (ctx) => {
        capturedScope = ctx.data.dependencyTokenScope;
        return { acquired: false, expiresAt: null };
      },
    };

    await runKgRefresh({
      workspaceDir: tmpDir,
      stepsOverride: {
        clone: makeStepModule({ workspaceDir: tmpDir, repoOwner: "org", repoRepo: "kg-repo", githubToken: "tok", clonedRef: "abc" }),
        dependencyAuth: capturingDepAuth,
        kgIngest: makeStepModule({ statsFile: null }),
        kgSnapshotPush: makeStepModule({ snapshotPushed: true, commitSha: "sha123" }),
      },
      reporter: { report: async () => undefined },
    });

    expect(capturedScope).toBe("installation");
  });

  it("dependency-auth step is skipped and pipeline succeeds when run_config has no dependencyTokenScope", async () => {
    // No AI_IMPLEMENT_RUN_CONFIG → dependencyTokenScope is undefined → dep-auth skip fires
    let depAuthCalled = false;
    const capturingDepAuth: StepModule = {
      run: async () => {
        depAuthCalled = true;
        return { acquired: false, expiresAt: null };
      },
    };

    const result = await runKgRefresh({
      workspaceDir: tmpDir,
      stepsOverride: {
        clone: makeStepModule({ workspaceDir: tmpDir, repoOwner: "org", repoRepo: "kg-repo", githubToken: "tok", clonedRef: "abc" }),
        dependencyAuth: capturingDepAuth,
        kgIngest: makeStepModule({ statsFile: null }),
        kgSnapshotPush: makeStepModule({ snapshotPushed: true, commitSha: "sha123" }),
      },
      reporter: { report: async () => undefined },
    });

    expect(depAuthCalled).toBe(false);
    expect(result.exitCode).toBe(0);
  });
});

// ── kgSnapshotPushStep — dryRun flag ─────────────────────────────────────────

describe("kgSnapshotPushStep — dryRun flag", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = testDir("kgpush-dry");
    delete process.env.AI_IMPLEMENT_WORKSPACE_MODE;
  });

  afterEach(() => {
    delete process.env.AI_IMPLEMENT_WORKSPACE_MODE;
  });

  function makeInputs(overrides: Record<string, unknown> = {}) {
    return {
      workspaceDir: tmpDir,
      githubToken: "fake-token",
      defaultBranch: "main",
      clonedRef: resolveHead(tmpDir),
      ...overrides,
    };
  }

  async function dryRunSources(ctx: ReturnType<typeof makeContext>): Promise<{ result: Record<string, unknown>; printed: string }> {
    initGitRepo(tmpDir);
    const clonedRef = resolveHead(tmpDir);
    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "docs.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-05T08:00:00Z");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const result = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef, dryRun: true }), noopReporter);
      return { result, printed: logSpy.mock.calls.map((c) => c.join(" ")).join("\n") };
    } finally {
      logSpy.mockRestore();
    }
  }

  it("renders a Sources table merging the tracker and ingest parts; the tracker entry wins for the same source", async () => {
    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", {
      fetched: true,
      teamCounts: [{ team: "AII", count: 12 }],
      teamResults: [
        { source: "tracker:AII", kind: "tracker", status: "success", reason: "", counts: { issues: 12 } },
        { source: "tracker:BAD", kind: "tracker", status: "failed", reason: "503", counts: {} },
      ],
    });
    ctx.setOutputs("kg-ingest", {
      statsFile: null,
      sourceResults: [
        { source: "code-repo", kind: "code", status: "success", reason: "", counts: { files: 40 } },
        { source: "docs:example.com", kind: "docs", status: "skipped", reason: "unreachable", counts: {} },
        { source: "tracker:AII", kind: "tracker", status: "failed", reason: "ingest view", counts: {} },
      ],
    });
    const { result, printed } = await dryRunSources(ctx);
    expect(printed).toContain("### Sources");
    expect(printed).toContain("| Source | Status | Reason | Counts |");
    expect(printed).toContain("| code-repo | success |  | files: 40 |");
    expect(printed).toContain("| docs:example.com | skipped | unreachable |  |");
    expect(printed).toContain("| tracker:AII | success |  | issues: 12 |");
    expect(printed).toContain("| tracker:BAD | failed | 503 |  |");
    expect(printed).not.toContain("ingest view");
    expect((result.sources as Array<{ source: string }>).map((r) => r.source)).toEqual([
      "code-repo", "docs:example.com", "tracker:AII", "tracker:BAD",
    ]);
  });

  it("still renders the tracker part when the ingest wrote no source-results.json", async () => {
    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", {
      fetched: true,
      teamCounts: [],
      teamResults: [{ source: "tracker:AII", kind: "tracker", status: "success", reason: "", counts: { issues: 3 } }],
    });
    ctx.setOutputs("kg-ingest", { statsFile: null, sourceResults: [] });
    const { result, printed } = await dryRunSources(ctx);
    expect(printed).toContain("| tracker:AII | success |  | issues: 3 |");
    expect(result.sources).toHaveLength(1);
  });

  it("returns { snapshotPushed: false, commitSha: null, prNumber: null } without pushing when dryRun=true", async () => {
    initGitRepo(tmpDir);
    const clonedRef = resolveHead(tmpDir);

    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "docs.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-03T10:00:00Z");

    const ctx = makeContext();
    const result = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef, dryRun: true }), noopReporter);
    expect(result.snapshotPushed).toBe(false);
    expect(result.commitSha).toBeNull();
    expect(result.prNumber).toBeNull();
  });

  it("prints the refresh report (per-part table, quads, team counts, guard verdict) and opens nothing when dryRun=true", async () => {
    initGitRepo(tmpDir);
    const clonedRef = resolveHead(tmpDir);

    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "docs.nt"), "<s> <p> <o> .\n<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-05T08:00:00Z");
    mkdirSync(join(tmpDir, "ai-output"), { recursive: true });
    writeFileSync(join(tmpDir, "ai-output", "kg-stats.json"), JSON.stringify({ quads: 777 }));

    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 2, teamCounts: [{ team: "AII", count: 2 }] });

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    let result;
    let printed = "";
    try {
      result = await kgSnapshotPushStep.run(
        ctx,
        makeInputs({ clonedRef, dryRun: true, repoOwner: "acme", repoRepo: "kg-repo" }),
        noopReporter,
      );
      // Read the calls before mockRestore — restore resets the recorded calls.
      printed = logSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    } finally {
      logSpy.mockRestore();
    }

    expect(result.snapshotPushed).toBe(false);
    expect(result.prNumber).toBeNull();
    expect(printed).toContain("kg-refresh report — 20260905T080000Z");
    expect(printed).toContain("**Quads serialized:** 777");
    expect(printed).toContain("- AII: 2");
    expect(printed).toContain("**Guard verdict:** clean (dry-run — no push)");

    // No branch was created locally — dry run touches no git remote state.
    const branches = execSync("git branch --list", { cwd: tmpDir }).toString();
    expect(branches).not.toContain("kg-refresh/");
  });

  it("Scope section reads 'in sync' with the mapped project count when scope input is absent/empty", async () => {
    initGitRepo(tmpDir);
    const clonedRef = resolveHead(tmpDir);

    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "docs.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-05T08:00:00Z");

    const ctx = makeContext();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    let printed = "";
    try {
      await kgSnapshotPushStep.run(
        ctx,
        makeInputs({ clonedRef, dryRun: true, scope: { addedRepos: [], addedTeams: [], mappedProjectCount: 4 } }),
        noopReporter,
      );
      printed = logSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    } finally {
      logSpy.mockRestore();
    }

    expect(printed).toContain("### Scope");
    expect(printed).toContain("in sync with 4 mapped projects");
  });

  it("Scope section lists added repos and teams when scope input is non-empty", async () => {
    initGitRepo(tmpDir);
    const clonedRef = resolveHead(tmpDir);

    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "docs.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-05T08:00:00Z");

    const ctx = makeContext();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    let printed = "";
    try {
      await kgSnapshotPushStep.run(
        ctx,
        makeInputs({
          clonedRef,
          dryRun: true,
          scope: { addedRepos: ["org/new-repo"], addedTeams: ["BDS"], mappedProjectCount: 4 },
        }),
        noopReporter,
      );
      printed = logSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    } finally {
      logSpy.mockRestore();
    }

    expect(printed).toContain("### Scope");
    expect(printed).toContain("repos added: `org/new-repo`");
    expect(printed).toContain("teams added: BDS");
  });

  it("still throws KgSnapshotMissingError for missing parts when dryRun=true", async () => {
    initGitRepo(tmpDir);
    const ctx = makeContext();
    await expect(
      kgSnapshotPushStep.run(ctx, makeInputs({ dryRun: true }), noopReporter),
    ).rejects.toBeInstanceOf(KgSnapshotMissingError);
  });

  it("returns guardVerdict: 'clean' and a populated partTable when a previous snapshot exists (AII-632)", async () => {
    initGitRepo(tmpDir);
    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "docs.nt"), "<s> <p> <o> .\n".repeat(100));
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-01-01T00:00:00Z");
    execSync("git add snapshot/", { cwd: tmpDir, stdio: "ignore" });
    execSync("git commit -m 'prev snapshot'", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);

    writeFileSync(join(tmpDir, "snapshot", "parts", "docs.nt"), "<s> <p> <o> .\n".repeat(105));
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-03T10:00:00Z");

    const ctx = makeContext();
    const result = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef, dryRun: true }), noopReporter);
    expect(result.guardVerdict).toBe("clean");
    expect(result.partTable).toEqual([{ part: "docs.nt", prev: "100", new: "105" }]);
  });

  it("still throws KgSnapshotTrackerRegressionError when dryRun=true", async () => {
    initGitRepo(tmpDir);
    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "issue.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "parts", "comment.nt"), "<s> <p> <o> .\n");
    // A non-tracker part that vanishes is a hard regression, so the dry run still refuses.
    writeFileSync(join(tmpDir, "snapshot", "parts", "doc.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-01-01T00:00:00Z");
    execSync("git add snapshot/", { cwd: tmpDir, stdio: "ignore" });
    execSync("git commit -m 'snapshot with tracker parts'", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);
    rmSync(join(tmpDir, "snapshot", "parts", "doc.nt"));

    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: false, issueCount: 0 });

    await expect(
      kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef, dryRun: true }), noopReporter),
    ).rejects.toBeInstanceOf(KgSnapshotTrackerRegressionError);
  });

  it("a content-regression refusal carries the per-part table on the thrown error, dryRun or not (AII-632)", async () => {
    initGitRepo(tmpDir);
    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "comment.nt"), "<s> <p> <o> .\n".repeat(9995));
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-01-01T00:00:00Z");
    execSync("git add snapshot/", { cwd: tmpDir, stdio: "ignore" });
    execSync("git commit -m 'prev snapshot with tracker parts'", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);

    // Shrinks below the zero-shrink rule for a non-empty tracker part.
    writeFileSync(join(tmpDir, "snapshot", "parts", "comment.nt"), "<s> <p> <o> .\n".repeat(3793));
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-12T00:00:00Z");

    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 5 });

    const err = await kgSnapshotPushStep
      .run(ctx, makeInputs({ clonedRef, dryRun: true }), noopReporter)
      .catch((e) => e);
    expect(err).toBeInstanceOf(KgSnapshotTrackerRegressionError);
    expect((err as KgSnapshotTrackerRegressionError).partTable).toEqual([
      { part: "comment.nt", prev: "9995", new: "3793" },
    ]);
  });
});

// ── kgSnapshotPushStep — refresh PR flow ──────────────────────────────────────
// Real git throughout (guards, commit, push); only the GitHub REST call for the PR
// is stubbed. The token-embedded https://github.com/... origin the step sets is
// redirected to the local bare remote via `git config url.<bare>.insteadOf <url>`,
// so the push itself is real and inspectable rather than hitting the network.

describe("kgSnapshotPushStep — refresh PR flow", () => {
  let tmpDir: string;
  let bareDir: string;
  let unrouted: FakeFetch;

  beforeEach(() => {
    tmpDir = testDir("kgpush-pr");
    bareDir = testDir("kgpush-pr-bare");
    initBareRepo(bareDir);
    delete process.env.AI_IMPLEMENT_WORKSPACE_MODE;
    unrouted = fakeFetch({}).install();
  });

  afterEach(() => {
    delete process.env.AI_IMPLEMENT_WORKSPACE_MODE;
  });

  function makeInputs(overrides: Record<string, unknown> = {}) {
    return {
      workspaceDir: tmpDir,
      githubToken: "fake-token",
      defaultBranch: "main",
      clonedRef: resolveHead(tmpDir),
      repoOwner: "acme",
      repoRepo: "kg-repo",
      ...overrides,
    };
  }

  /**
   * The step embeds a fresh token in the origin URL before pushing (`remote set-url
   * origin https://x-access-token:<token>@github.com/<owner>/<repo>.git`). Rewrite
   * that literal URL to the local bare remote so the push lands somewhere real and
   * inspectable instead of trying to reach github.com.
   */
  function redirectGithubRemote(): void {
    execSync(
      `git config url."${bareDir}".insteadOf "https://x-access-token:fake-token@github.com/acme/kg-repo.git"`,
      { cwd: tmpDir, stdio: "ignore" },
    );
  }

  function branchesOnBare(): string {
    // argv form: a shell would choke on the `%(` in the format string.
    return spawnSync("git", ["for-each-ref", "refs/heads", "--format=%(refname)"], { cwd: bareDir }).stdout.toString();
  }

  it("publishes a live customer snapshot PR without sending a Stardog package", async () => {
    initGitRepo(tmpDir);
    execSync(`git remote add origin "${bareDir}"`, { cwd: tmpDir, stdio: "ignore" });
    execSync("git push origin HEAD:refs/heads/main", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);
    redirectGithubRemote();

    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "docs.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-05T08:00:00Z");
    mkdirSync(join(tmpDir, "ai-output"), { recursive: true });
    writeFileSync(join(tmpDir, "ai-output", "kg-stats.json"), JSON.stringify({ quads: 4242 }));

    const github = refreshPrApi(17);

    const ctx = makeContext();
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 2, teamCounts: [{ team: "AII", count: 2 }] });

    expect(ctx.data.kgBaseMode).not.toBe(true);
    vi.mocked(sendStardogPackage).mockClear();
    const result = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef, dryRun: false }), noopReporter);

    expect(sendStardogPackage).not.toHaveBeenCalled();
    expect(result.snapshotPushed).toBe(true);
    expect(result.prNumber).toBe(17);
    expect(branchesOnBare()).toContain("refs/heads/kg-refresh/20260905T080000Z");

    expect(github.calls).toHaveLength(1);
    expect(github.calls[0].url.href).toBe("https://api.github.com/repos/acme/kg-repo/pulls");
    const body = JSON.parse(github.calls[0].body);
    expect(body.head).toBe("kg-refresh/20260905T080000Z");
    expect(body.base).toBe("main");
    expect(body.title).toBe("kg-refresh: snapshot @ 20260905T080000Z (4242 quads)");
    expect(body.body).toContain("**Quads serialized:** 4242");
    expect(body.body).toContain("- AII: 2");
    expect(body.body).toContain("**Guard verdict:** clean");
    expect(body.draft).toBeUndefined();
  });

  it("stages and commits sources.yml alongside snapshot/ when scope has additions, and the report names them", async () => {
    initGitRepo(tmpDir);
    execSync(`git remote add origin "${bareDir}"`, { cwd: tmpDir, stdio: "ignore" });
    execSync("git push origin HEAD:refs/heads/main", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);
    redirectGithubRemote();

    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "docs.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-05T08:00:00Z");
    // kg-scope-reconcile already ran earlier in the pipeline and wrote sources.yml —
    // simulate that by writing it directly into the (uncommitted) working tree.
    writeFileSync(join(tmpDir, "sources.yml"), "secondary_repos:\n  - slug: org/new-repo\n");

    const github = refreshPrApi(18);

    const ctx = makeContext();
    const result = await kgSnapshotPushStep.run(
      ctx,
      makeInputs({ clonedRef, scope: { addedRepos: ["org/new-repo"], addedTeams: [], mappedProjectCount: 3 } }),
      noopReporter,
    );

    expect(result.snapshotPushed).toBe(true);
    expect(result.prNumber).toBe(18);

    const committedFiles = execSync("git show --name-only --pretty=format: HEAD", { cwd: tmpDir }).toString();
    expect(committedFiles).toContain("sources.yml");
    expect(committedFiles).toContain("snapshot/");

    const body = JSON.parse(github.calls[0].body);
    expect(body.body).toContain("### Scope");
    expect(body.body).toContain("repos added: `org/new-repo`");
  });

  it("does not stage sources.yml when scope has no additions", async () => {
    initGitRepo(tmpDir);
    execSync(`git remote add origin "${bareDir}"`, { cwd: tmpDir, stdio: "ignore" });
    execSync("git push origin HEAD:refs/heads/main", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);
    redirectGithubRemote();

    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "docs.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-05T08:00:00Z");
    // An uncommitted, untracked sources.yml with no scope additions declared must not be staged.
    writeFileSync(join(tmpDir, "sources.yml"), "code_repo:\n  slug: org/code-repo\n");

    refreshPrApi(19);

    const ctx = makeContext();
    await kgSnapshotPushStep.run(
      ctx,
      makeInputs({ clonedRef, scope: { addedRepos: [], addedTeams: [], mappedProjectCount: 1 } }),
      noopReporter,
    );

    const committedFiles = execSync("git show --name-only --pretty=format: HEAD", { cwd: tmpDir }).toString();
    expect(committedFiles).not.toContain("sources.yml");
  });

  it("stages the orchestrator document with no scope additions and reports in sync", async () => {
    initGitRepo(tmpDir);
    execSync(`git remote add origin "${bareDir}"`, { cwd: tmpDir, stdio: "ignore" });
    execSync("git push origin HEAD:refs/heads/main", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);
    redirectGithubRemote();

    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "docs.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-05T08:00:00Z");
    // The orchestrator document must be staged even when no scope additions are declared.
    writeFileSync(join(tmpDir, "sources.yml"), "code_repo:\n  slug: org/code-repo\n");

    const github = refreshPrApi(19);

    const ctx = makeContext({ kgSourcesYml: "code_repo:\n  slug: org/code-repo\n" });
    await kgSnapshotPushStep.run(
      ctx,
      makeInputs({ clonedRef, scope: { addedRepos: [], addedTeams: [], mappedProjectCount: 1 } }),
      noopReporter,
    );

    const committedFiles = execSync("git show --name-only --pretty=format: HEAD", { cwd: tmpDir }).toString();
    expect(committedFiles).toContain("sources.yml");
    expect(committedFiles).toContain("snapshot/");
    expect(JSON.parse(github.calls[0].body).body).toContain("in sync");
  });

  it("titles the PR with '?' quads when kg-stats.json is absent", async () => {
    initGitRepo(tmpDir);
    execSync(`git remote add origin "${bareDir}"`, { cwd: tmpDir, stdio: "ignore" });
    execSync("git push origin HEAD:refs/heads/main", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);
    redirectGithubRemote();

    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "docs.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-06T00:00:00Z");

    const github = refreshPrApi(1);

    const ctx = makeContext();
    const result = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter);
    expect(result.prNumber).toBe(1);

    const body = JSON.parse(github.calls[0].body);
    expect(body.title).toBe("kg-refresh: snapshot @ 20260906T000000Z (? quads)");
  });

  it("--force-with-lease refuses the push when the stamp's branch already exists on the remote", async () => {
    initGitRepo(tmpDir);
    execSync(`git remote add origin "${bareDir}"`, { cwd: tmpDir, stdio: "ignore" });
    execSync("git push origin HEAD:refs/heads/main", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);
    redirectGithubRemote();
    // Pre-create the branch this stamp would target — the explicit "must be absent" lease
    // must refuse rather than silently force-overwriting someone else's push.
    execSync("git push origin HEAD:refs/heads/kg-refresh/20260907T000000Z", { cwd: tmpDir, stdio: "ignore" });

    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "docs.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-07T00:00:00Z");

    const ctx = makeContext();
    await expect(
      kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter),
    ).rejects.toThrow(/git push failed/);
    expect(unrouted.calls).toEqual([]);
  });

  it("pushes but skips opening the PR when repoOwner/repoRepo are absent", async () => {
    initGitRepo(tmpDir);
    execSync(`git remote add origin "${bareDir}"`, { cwd: tmpDir, stdio: "ignore" });
    execSync("git push origin HEAD:refs/heads/main", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);

    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "docs.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-08T00:00:00Z");

    const ctx = makeContext();
    const result = await kgSnapshotPushStep.run(
      ctx,
      makeInputs({ clonedRef, repoOwner: undefined, repoRepo: undefined }),
      noopReporter,
    );
    expect(result.snapshotPushed).toBe(true);
    expect(result.prNumber).toBeNull();
    expect(branchesOnBare()).toContain("refs/heads/kg-refresh/20260908T000000Z");
    expect(unrouted.calls).toEqual([]);
  });

  it("posts a count-step learnings comment when a part's line count moves more than 20%", async () => {
    initGitRepo(tmpDir);
    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "docs.nt"), Array.from({ length: 100 }, (_, i) => `<s> <p> <o${i}> .`).join("\n") + "\n");
    execSync("git add snapshot/", { cwd: tmpDir, stdio: "ignore" });
    execSync("git commit -m 'previous snapshot'", { cwd: tmpDir, stdio: "ignore" });
    execSync(`git remote add origin "${bareDir}"`, { cwd: tmpDir, stdio: "ignore" });
    execSync("git push origin HEAD:refs/heads/main", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);
    redirectGithubRemote();

    // 130 lines vs. 100 previous is +30% — clears the 50%-shrink guard (it's growth) but
    // crosses the 20% learnings threshold.
    writeFileSync(join(tmpDir, "snapshot", "parts", "docs.nt"), Array.from({ length: 130 }, (_, i) => `<s> <p> <o${i}> .`).join("\n") + "\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-09T00:00:00Z");

    const github = refreshPrApi(21);

    const ctx = makeContext();
    const result = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter);

    expect(result.prNumber).toBe(21);
    expect(github.calls).toHaveLength(2);
    expect(github.calls[1].url.href).toBe("https://api.github.com/repos/acme/kg-repo/issues/21/comments");
    const commentBody = JSON.parse(github.calls[1].body).body as string;
    expect(commentBody.split("\n")[0]).toBe("# ai-implement-kg-refresh-learnings");
    expect(commentBody).toContain("**Class:** count-step");
    expect(commentBody).toContain("docs.nt: 100 → 130 lines");
  });

  it("posts a source-missing learnings comment when a configured secondary repo has no cloned checkout", async () => {
    initGitRepo(tmpDir);
    execSync(`git remote add origin "${bareDir}"`, { cwd: tmpDir, stdio: "ignore" });
    execSync("git push origin HEAD:refs/heads/main", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);
    redirectGithubRemote();

    writeFileSync(join(tmpDir, "sources.yml"), "secondary_repos:\n  - slug: acme/other-repo\n");
    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "docs.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-09T01:00:00Z");
    // No repos/other-repo directory created — the clone never happened.

    const github = refreshPrApi(22);

    const ctx = makeContext();
    const result = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter);

    expect(result.prNumber).toBe(22);
    expect(github.calls).toHaveLength(2);
    const commentBody = JSON.parse(github.calls[1].body).body as string;
    expect(commentBody.split("\n")[0]).toBe("# ai-implement-kg-refresh-learnings");
    expect(commentBody).toContain("**Class:** source-missing");
    expect(commentBody).toContain("acme/other-repo");
  });

  it("posts a source-missing learnings comment when the configured code repo's checkout is empty", async () => {
    initGitRepo(tmpDir);
    execSync(`git remote add origin "${bareDir}"`, { cwd: tmpDir, stdio: "ignore" });
    execSync("git push origin HEAD:refs/heads/main", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);
    redirectGithubRemote();

    writeFileSync(join(tmpDir, "sources.yml"), "code_repo: acme/code-repo\n");
    // code-repo/ was cloned (clone-code-repo succeeded, kg-ingest's !codeRepoDir check
    // passed) but the checkout has no content beyond .git — the reachable half of the
    // code-repo "came back empty" case.
    mkdirSync(join(tmpDir, "code-repo", ".git"), { recursive: true });
    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "docs.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-09T01:30:00Z");

    const github = refreshPrApi(25);

    const ctx = makeContext();
    const result = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter);

    expect(result.prNumber).toBe(25);
    expect(github.calls).toHaveLength(2);
    const commentBody = JSON.parse(github.calls[1].body).body as string;
    expect(commentBody.split("\n")[0]).toBe("# ai-implement-kg-refresh-learnings");
    expect(commentBody).toContain("**Class:** source-missing");
    expect(commentBody).toContain("acme/code-repo");
  });

  it("posts an ingest-warnings learnings comment when kg-ingest.log has WARN/ERROR lines", async () => {
    initGitRepo(tmpDir);
    execSync(`git remote add origin "${bareDir}"`, { cwd: tmpDir, stdio: "ignore" });
    execSync("git push origin HEAD:refs/heads/main", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);
    redirectGithubRemote();

    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "docs.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-09T02:00:00Z");
    mkdirSync(join(tmpDir, "ai-output"), { recursive: true });
    writeFileSync(join(tmpDir, "ai-output", "kg-ingest.log"), "INFO starting ingest\nWARN embedding model fell back to CPU\n");

    const github = refreshPrApi(23);

    const ctx = makeContext();
    const result = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter);

    expect(result.prNumber).toBe(23);
    expect(github.calls).toHaveLength(2);
    const commentBody = JSON.parse(github.calls[1].body).body as string;
    expect(commentBody).toContain("**Class:** ingest-warnings");
    expect(commentBody).toContain("WARN embedding model fell back to CPU");
  });

  it("posts no learnings comment on a clean refresh", async () => {
    initGitRepo(tmpDir);
    execSync(`git remote add origin "${bareDir}"`, { cwd: tmpDir, stdio: "ignore" });
    execSync("git push origin HEAD:refs/heads/main", { cwd: tmpDir, stdio: "ignore" });
    const clonedRef = resolveHead(tmpDir);
    redirectGithubRemote();

    mkdirSync(join(tmpDir, "snapshot", "parts"), { recursive: true });
    writeFileSync(join(tmpDir, "snapshot", "parts", "docs.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.npz"), "binary");
    writeFileSync(join(tmpDir, "snapshot", "embeddings.stamp"), "2026-09-09T03:00:00Z");

    const github = refreshPrApi(24);

    const ctx = makeContext();
    const result = await kgSnapshotPushStep.run(ctx, makeInputs({ clonedRef }), noopReporter);

    expect(result.prNumber).toBe(24);
    // Only the PR-create call — no second call for a learnings comment.
    expect(github.calls).toHaveLength(1);
  });
});

// ── kg-snapshot-push — learnings classification (pure functions) ─────────────

describe("classifyRefreshAnomaly", () => {
  const clean = {
    guardVerdict: "clean",
    partRows: [{ part: "docs.nt", prev: "100", next: "105", delta: "+5" }],
    configuredSecondaryRepos: [{ slug: "acme/other" }],
    secondaryRepoOutcomes: [{ slug: "acme/other", branch: "main", commit: "abc123" }],
    codeRepo: null as { slug: string; empty: boolean } | null,
    ingestWarnings: [],
  };

  it("returns null for a clean run", () => {
    expect(classifyRefreshAnomaly(clean)).toBeNull();
  });

  it("classifies guard-refused when the guard verdict is not clean", () => {
    const result = classifyRefreshAnomaly({ ...clean, guardVerdict: "refused: shrink below threshold" });
    expect(result?.class).toBe("guard-refused");
    expect(result?.facts.join(" ")).toContain("refused: shrink below threshold");
  });

  it("classifies a held verdict as guard-held, naming the shrunk parts", () => {
    const result = classifyRefreshAnomaly({
      ...clean,
      guardVerdict: "held",
      partRows: [
        { part: "comment.nt", prev: "9995", next: "3793", delta: "-6202" },
        { part: "docs.nt", prev: "100", next: "130", delta: "+30" },
      ],
    });
    expect(result?.class).toBe("guard-held");
    expect(result?.facts).toContain("comment.nt: 9995 → 3793 lines (-6202)");
    expect(result?.subjects).toEqual(["comment.nt"]);
  });

  it("classifies count-step on a >20% growth", () => {
    const result = classifyRefreshAnomaly({
      ...clean,
      partRows: [{ part: "docs.nt", prev: "100", next: "130", delta: "+30" }],
    });
    expect(result?.class).toBe("count-step");
    expect(result?.subjects).toEqual(["docs.nt"]);
  });

  it("classifies count-step on a >20% shrink that still clears the 50% guard", () => {
    const result = classifyRefreshAnomaly({
      ...clean,
      partRows: [{ part: "docs.nt", prev: "100", next: "70", delta: "-30" }],
    });
    expect(result?.class).toBe("count-step");
  });

  it("does not classify count-step at or below the 20% threshold", () => {
    const result = classifyRefreshAnomaly({
      ...clean,
      partRows: [{ part: "docs.nt", prev: "100", next: "120", delta: "+20" }],
    });
    expect(result).toBeNull();
  });

  it("skips rows where prev or next is 'missing' rather than producing NaN/Infinity matches", () => {
    const result = classifyRefreshAnomaly({
      ...clean,
      partRows: [{ part: "docs.nt", prev: "missing", next: "50", delta: "—" }],
    });
    expect(result).toBeNull();
  });

  it("classifies source-missing when a configured secondary repo has no outcome entry", () => {
    const result = classifyRefreshAnomaly({ ...clean, secondaryRepoOutcomes: [] });
    expect(result?.class).toBe("source-missing");
    expect(result?.subjects).toEqual(["acme/other"]);
  });

  it("classifies source-missing when the configured code repo's checkout is empty", () => {
    const result = classifyRefreshAnomaly({ ...clean, codeRepo: { slug: "acme/code-repo", empty: true } });
    expect(result?.class).toBe("source-missing");
    expect(result?.subjects).toEqual(["acme/code-repo"]);
    expect(result?.facts.join(" ")).toContain("code repo `acme/code-repo`");
    expect(result?.facts.join(" ")).toContain("checkout under code-repo/ has no content");
  });

  it("does not classify source-missing when the configured code repo's checkout is non-empty", () => {
    const result = classifyRefreshAnomaly({ ...clean, codeRepo: { slug: "acme/code-repo", empty: false } });
    expect(result).toBeNull();
  });

  it("reports both a missing secondary repo and an empty code repo together", () => {
    const result = classifyRefreshAnomaly({
      ...clean,
      secondaryRepoOutcomes: [],
      codeRepo: { slug: "acme/code-repo", empty: true },
    });
    expect(result?.class).toBe("source-missing");
    expect(result?.subjects).toEqual(["acme/other", "acme/code-repo"]);
  });

  it("classifies ingest-warnings when warnings exist and nothing else is anomalous", () => {
    const result = classifyRefreshAnomaly({ ...clean, ingestWarnings: ["ERROR could not embed doc 4"] });
    expect(result?.class).toBe("ingest-warnings");
  });

  it("prefers source-missing over count-step over ingest-warnings when several are true at once", () => {
    const result = classifyRefreshAnomaly({
      guardVerdict: "clean",
      partRows: [{ part: "docs.nt", prev: "100", next: "130", delta: "+30" }],
      configuredSecondaryRepos: [{ slug: "acme/other" }],
      secondaryRepoOutcomes: [],
      codeRepo: null,
      ingestWarnings: ["WARN something"],
    });
    expect(result?.class).toBe("source-missing");
  });

  it("prefers guard-refused over every other class", () => {
    const result = classifyRefreshAnomaly({
      guardVerdict: "refused",
      partRows: [{ part: "docs.nt", prev: "100", next: "130", delta: "+30" }],
      configuredSecondaryRepos: [{ slug: "acme/other" }],
      secondaryRepoOutcomes: [],
      codeRepo: null,
      ingestWarnings: ["WARN something"],
    });
    expect(result?.class).toBe("guard-refused");
  });
});

describe("buildLearningsComment", () => {
  it("renders the marker byte-exact as the first line, followed by the fixed sections in order", () => {
    const body = buildLearningsComment(
      { class: "ingest-warnings", facts: ["WARN something happened"], subjects: ["ai-output/kg-ingest.log"] },
      "20260909T030000Z",
    );
    const lines = body.split("\n");
    expect(lines[0]).toBe("# ai-implement-kg-refresh-learnings");
    expect(body).toContain("**Refresh:** 20260909T030000Z");
    expect(body).toContain("**Class:** ingest-warnings");
    expect(body.indexOf("## What happened")).toBeGreaterThan(0);
    expect(body.indexOf("## Why (as far as the run knows)")).toBeGreaterThan(body.indexOf("## What happened"));
    expect(body.indexOf("## Applies to")).toBeGreaterThan(body.indexOf("## Why (as far as the run knows)"));
    expect(body).toContain("- WARN something happened");
    expect(body).toContain("- ai-output/kg-ingest.log");
  });
});

// ── kgTrackerDataStep — KG_TRACKER_DATA_FILE preload ─────────────────────────

describe("kgTrackerDataStep — KG_TRACKER_DATA_FILE preload", () => {
  let tmpDir: string;
  let preloadFile: string;
  let savedEnv: string | undefined;

  beforeEach(() => {
    tmpDir = testDir("kgtracker-preload");
    preloadFile = join(tmpDir, "tracker-data.json");
    savedEnv = process.env.KG_TRACKER_DATA_FILE;
  });

  afterEach(() => {
    if (savedEnv === undefined) delete process.env.KG_TRACKER_DATA_FILE;
    else process.env.KG_TRACKER_DATA_FILE = savedEnv;
  });

  it("returns { fetched: true, issueCount: N } and writes tracker-data.json when KG_TRACKER_DATA_FILE points to a valid file", async () => {
    const issues = [
      { id: "1", createdAt: "2026-12-01T10:00:00.000Z" },
      { id: "2", createdAt: null },
      { id: "3", createdAt: "2026-12-03T10:00:00.000Z" },
    ];
    writeFileSync(preloadFile, JSON.stringify(issues));
    process.env.KG_TRACKER_DATA_FILE = preloadFile;

    const written: Array<[string, string]> = [];
    const result = await kgTrackerDataStep.run(
      makeContext(),
      {
        callbackUrl: null,
        workspaceDir: tmpDir,
        writeFileSyncImpl: (p, d) => written.push([p, d]),
      },
      noopReporter,
    );

    expect(result).toEqual({ fetched: true, failedTeams: [], issueCount: 3, teamCounts: [] , teamResults: [] });
    expect(written).toHaveLength(1);
    expect(written[0][0]).toBe(join(tmpDir, "tracker-data.json"));
    expect(JSON.parse(written[0][1])).toEqual(issues);
  });

  it("reports issueCount=0 when preloaded file contains a non-array JSON value", async () => {
    writeFileSync(preloadFile, JSON.stringify({ count: 5 }));
    process.env.KG_TRACKER_DATA_FILE = preloadFile;

    const result = await kgTrackerDataStep.run(
      makeContext(),
      { callbackUrl: null, workspaceDir: tmpDir, writeFileSyncImpl: () => undefined },
      noopReporter,
    );

    expect(result).toEqual({ fetched: true, failedTeams: [], issueCount: 0, teamCounts: [] , teamResults: [] });
  });

  it("falls through to normal flow when KG_TRACKER_DATA_FILE points to a non-existent file", async () => {
    process.env.KG_TRACKER_DATA_FILE = join(tmpDir, "no-such-file.json");

    const result = await kgTrackerDataStep.run(
      makeContext(),
      { callbackUrl: null, workspaceDir: tmpDir },
      noopReporter,
    );

    // callbackUrl is null → normal flow returns fetched=false
    expect(result).toEqual({ fetched: false, failedTeams: [], issueCount: 0, teamCounts: [] , teamResults: [] });
  });
});

// ── runKgRefresh — dev-harness mode (AI_IMPLEMENT_DEP_TOKEN_OVERRIDE) ─────────

describe("runKgRefresh — dev-harness dep-token-override", () => {
  let tmpDir: string;
  const originalEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmpDir = testDir("kgrefresh-devharness");
    for (const k of ["GITHUB_OWNER", "GITHUB_REPO", "GITHUB_TOKEN", "GITHUB_DEFAULT_BRANCH", "WORKSPACE_DIR", "AI_IMPLEMENT_DEP_TOKEN_OVERRIDE", "AI_IMPLEMENT_KG_DRY_RUN", "AI_IMPLEMENT_RUN_CONFIG"]) {
      originalEnv[k] = process.env[k];
    }
    process.env.GITHUB_OWNER = "org";
    process.env.GITHUB_REPO = "kg-repo";
    process.env.GITHUB_TOKEN = "tok";
    process.env.GITHUB_DEFAULT_BRANCH = "main";
  });

  afterEach(() => {
    for (const k of ["GITHUB_OWNER", "GITHUB_REPO", "GITHUB_TOKEN", "GITHUB_DEFAULT_BRANCH", "WORKSPACE_DIR", "AI_IMPLEMENT_DEP_TOKEN_OVERRIDE", "AI_IMPLEMENT_KG_DRY_RUN", "AI_IMPLEMENT_RUN_CONFIG"]) {
      if (originalEnv[k] === undefined) delete process.env[k];
      else process.env[k] = originalEnv[k];
    }
  });

  it("uses makeDevHarnessDependencyAuthStep (acquired=true, sets dependencyToken) when AI_IMPLEMENT_DEP_TOKEN_OVERRIDE is set and run_config has dependencyTokenScope", async () => {
    process.env.AI_IMPLEMENT_DEP_TOKEN_OVERRIDE = "operator-gh-token";
    // Provide a run config with dependencyTokenScope so the dep-auth step is not skipped.
    process.env.AI_IMPLEMENT_RUN_CONFIG = devHarnessRunConfig({ dependencyTokenScope: "installation" });

    let capturedDependencyToken: unknown;
    let capturedAcquired: unknown;
    // kg-ingest receives both clone and clone-code-repo outputs via context — capture
    // dependencyToken from context to verify makeDevHarnessDependencyAuthStep ran.
    const capturingKgTrackerData: StepModule = {
      run: async (ctx) => {
        capturedDependencyToken = ctx.data.dependencyToken;
        capturedAcquired = ctx.getOutputs("dependency-auth").acquired;
        return { fetched: false, issueCount: 0 };
      },
    };

    await runKgRefresh({
      workspaceDir: tmpDir,
      stepsOverride: {
        clone: makeStepModule({ workspaceDir: tmpDir, repoOwner: "org", repoRepo: "kg-repo", githubToken: "tok", clonedRef: "abc" }),
        // NO dependencyAuth override — let the built-in makeDevHarnessDependencyAuthStep run
        kgTrackerData: capturingKgTrackerData,
        kgIngest: makeStepModule({ statsFile: null }),
        kgSnapshotPush: makeStepModule({ snapshotPushed: false, commitSha: null }),
      },
      reporter: { report: async () => undefined },
    });

    // makeDevHarnessDependencyAuthStep sets context.data.dependencyToken to the override token
    expect(capturedDependencyToken).toBe("operator-gh-token");
    expect(capturedAcquired).toBe(true);
  });

  it("acquires a dependency token even when run_config omits dependencyTokenScope entirely (matches the real dev harness — AII-601 regression)", async () => {
    process.env.AI_IMPLEMENT_DEP_TOKEN_OVERRIDE = "operator-gh-token";
    // src/dev-harness/index.ts's runConfig for --phase kg-refresh never sets
    // dependencyTokenScope — only runnerPhase, baseBranch, maxTurns, maxIterations,
    // profiles. Omitting it here is what the previous test at the describe's first
    // case masked: with dependencyTokenScope absent, the shared dependency-auth skip
    // in pipeline-loader.ts (`!ctx.data.dependencyTokenScope`) fired and the stub
    // below never ran, leaving clone-code-repo/clone-secondary-repos to skip silently.
    process.env.AI_IMPLEMENT_RUN_CONFIG = devHarnessRunConfig();

    let capturedDependencyToken: unknown;
    let capturedAcquired: unknown;
    let capturedScope: unknown;
    const capturingKgTrackerData: StepModule = {
      run: async (ctx) => {
        capturedDependencyToken = ctx.data.dependencyToken;
        capturedAcquired = ctx.getOutputs("dependency-auth").acquired;
        capturedScope = ctx.data.dependencyTokenScope;
        return { fetched: false, issueCount: 0 };
      },
    };

    await runKgRefresh({
      workspaceDir: tmpDir,
      stepsOverride: {
        clone: makeStepModule({ workspaceDir: tmpDir, repoOwner: "org", repoRepo: "kg-repo", githubToken: "tok", clonedRef: "abc" }),
        // NO dependencyAuth override — let the built-in makeDevHarnessDependencyAuthStep run
        kgTrackerData: capturingKgTrackerData,
        kgIngest: makeStepModule({ statsFile: null }),
        kgSnapshotPush: makeStepModule({ snapshotPushed: false, commitSha: null }),
      },
      reporter: { report: async () => undefined },
    });

    expect(capturedScope).toBe("installation");
    expect(capturedAcquired).toBe(true);
    expect(capturedDependencyToken).toBe("operator-gh-token");
  });

  it("propagates kgDryRun=true to pipeline context when AI_IMPLEMENT_KG_DRY_RUN=true", async () => {
    process.env.AI_IMPLEMENT_KG_DRY_RUN = "true";

    let capturedKgDryRun: unknown;
    const capturingKgSnapshotPush: StepModule = {
      run: async (ctx) => {
        capturedKgDryRun = ctx.data.kgDryRun;
        return { snapshotPushed: false, commitSha: null };
      },
    };

    await runKgRefresh({
      workspaceDir: tmpDir,
      stepsOverride: {
        clone: makeStepModule({ workspaceDir: tmpDir, repoOwner: "org", repoRepo: "kg-repo", githubToken: "tok", clonedRef: "abc" }),
        kgTrackerData: makeStepModule({ fetched: false, issueCount: 0 }),
        kgIngest: makeStepModule({ statsFile: null }),
        kgSnapshotPush: capturingKgSnapshotPush,
      },
      reporter: { report: async () => undefined },
    });

    expect(capturedKgDryRun).toBe(true);
  });

  it("propagates kgDryRun=true from the run_config envelope even when AI_IMPLEMENT_KG_DRY_RUN is unset (AII-632)", async () => {
    process.env.AI_IMPLEMENT_RUN_CONFIG = dispatchedRunConfig({ dryRun: true });

    let capturedKgDryRun: unknown;
    const capturingKgSnapshotPush: StepModule = {
      run: async (ctx) => {
        capturedKgDryRun = ctx.data.kgDryRun;
        return { snapshotPushed: false, commitSha: null };
      },
    };

    await runKgRefresh({
      workspaceDir: tmpDir,
      stepsOverride: {
        clone: makeStepModule({ workspaceDir: tmpDir, repoOwner: "org", repoRepo: "kg-repo", githubToken: "tok", clonedRef: "abc" }),
        kgTrackerData: makeStepModule({ fetched: false, issueCount: 0 }),
        kgIngest: makeStepModule({ statsFile: null }),
        kgSnapshotPush: capturingKgSnapshotPush,
      },
      reporter: { report: async () => undefined },
    });

    expect(capturedKgDryRun).toBe(true);
  });

  it("kgDryRun resolves false when neither the envelope nor AI_IMPLEMENT_KG_DRY_RUN is set", async () => {
    let capturedKgDryRun: unknown;
    const capturingKgSnapshotPush: StepModule = {
      run: async (ctx) => {
        capturedKgDryRun = ctx.data.kgDryRun;
        return { snapshotPushed: true, commitSha: "sha" };
      },
    };

    await runKgRefresh({
      workspaceDir: tmpDir,
      stepsOverride: {
        clone: makeStepModule({ workspaceDir: tmpDir, repoOwner: "org", repoRepo: "kg-repo", githubToken: "tok", clonedRef: "abc" }),
        kgTrackerData: makeStepModule({ fetched: false, issueCount: 0 }),
        kgIngest: makeStepModule({ statsFile: null }),
        kgSnapshotPush: capturingKgSnapshotPush,
      },
      reporter: { report: async () => undefined },
    });

    expect(capturedKgDryRun).toBe(false);
  });
});


// ── devHarnessKgCloneStep — replaces the entrypoint's clone (AII-600) ────────
describe("devHarnessKgCloneStep", () => {
  let srcDir: string;
  let wsDir: string;
  beforeEach(() => {
    srcDir = testDir("kg-src");
    wsDir = testDir("kg-ws");
    initGitRepo(srcDir);
    process.env.KG_SOURCE_DIR = srcDir;
  });
  afterEach(() => {
    delete process.env.KG_SOURCE_DIR;
  });

  it("clones into an empty workspace", async () => {
    const ctx = makeContext();
    const out = await devHarnessKgCloneStep.run(ctx, { workspaceDir: wsDir }, noopReporter);
    expect(out.clonedRef).toBe(resolveHead(srcDir));
    expect(existsSync(join(wsDir, "README.md"))).toBe(true);
  });

  it("clears a workspace the entrypoint already populated, then clones from /kg-source", async () => {
    // Simulate session/entrypoint.sh: a throwaway clone (any content) already sits in the workspace.
    writeFileSync(join(wsDir, "stale.txt"), "from the entrypoint clone");
    mkdirSync(join(wsDir, ".git"), { recursive: true });
    const ctx = makeContext();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    let printed = "";
    let out: Record<string, unknown>;
    try {
      out = await devHarnessKgCloneStep.run(ctx, { workspaceDir: wsDir }, noopReporter);
      printed = logSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    } finally {
      logSpy.mockRestore();
    }
    expect(printed).toContain("replacing the entrypoint's clone");
    expect(existsSync(join(wsDir, "stale.txt"))).toBe(false);
    expect(existsSync(join(wsDir, "README.md"))).toBe(true);
    expect(out!.clonedRef).toBe(resolveHead(srcDir));
  });

  // clone-code-repo and clone-secondary-repos resolve to this same moduleKey (no
  // moduleId in pipelines/kg-refresh.yml). Forcing AI_IMPLEMENT_WORKSPACE_MODE=mounted
  // routes the real cloneStep's targetDir/targets branches to a deterministic,
  // network-free early return — a return shape devHarnessKgCloneStep's own
  // file:///kg-source logic can never produce, since it ignores targetDir/targets and
  // always reports cloneMethod "fresh". Observing that shape proves delegation (AII-601).
  it("delegates to the real cloneStep when inputs.targetDir is set (clone-code-repo)", async () => {
    process.env.AI_IMPLEMENT_WORKSPACE_MODE = "mounted";
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const ctx = makeContext();
      const out = await devHarnessKgCloneStep.run(
        ctx,
        {
          workspaceDir: wsDir,
          targetDir: "code-repo",
          repoOwner: "BuildDownAI",
          repoRepo: "AI-Implement",
          branch: "testing",
          githubToken: "",
        },
        noopReporter,
      );
      expect(out.workspaceDir).toBe(join(wsDir, "code-repo"));
      expect(out.cloneMethod).toBe("mounted");
      expect(warnSpy.mock.calls.map((c) => c.join(" ")).join("\n")).toContain(
        "mounted mode: skipping secondary clone into code-repo",
      );
    } finally {
      warnSpy.mockRestore();
      delete process.env.AI_IMPLEMENT_WORKSPACE_MODE;
    }
  });

  it("delegates to the real cloneStep when inputs.targets is set (clone-secondary-repos)", async () => {
    process.env.AI_IMPLEMENT_WORKSPACE_MODE = "mounted";
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const ctx = makeContext();
      const out = await devHarnessKgCloneStep.run(
        ctx,
        {
          workspaceDir: wsDir,
          targets: [{ repoOwner: "BuildDownAI", repoRepo: "docs", targetDir: join("repos", "docs") }],
        },
        noopReporter,
      );
      expect(out).toEqual({ clonedCount: 0 });
      expect(warnSpy.mock.calls.map((c) => c.join(" ")).join("\n")).toContain(
        "mounted mode: skipping secondary clones",
      );
    } finally {
      warnSpy.mockRestore();
      delete process.env.AI_IMPLEMENT_WORKSPACE_MODE;
    }
  });
});

// ── makeDevHarnessDependencyAuthStep — credential-helper parity (AII-601) ────
describe("makeDevHarnessDependencyAuthStep", () => {
  afterEach(() => {
    delete process.env.GIT_DEPENDENCY_TOKEN_FILE;
  });

  it("sets context.data.dependencyToken to the override token and returns acquired=true, expiresAt=null", async () => {
    const ctx = makeContext();
    const step = makeDevHarnessDependencyAuthStep("operator-gh-token", {
      writeFileSyncImpl: vi.fn(),
      spawnSyncImpl: vi.fn().mockReturnValue({ status: 0, stdout: Buffer.from(""), stderr: Buffer.from("") }),
    });

    const out = await step.run(ctx, {}, noopReporter);

    expect(ctx.data.dependencyToken).toBe("operator-gh-token");
    expect(out).toEqual({ acquired: true, expiresAt: null });
  });

  it("writes a token cache file with expires_at: null and points GIT_DEPENDENCY_TOKEN_FILE at it", async () => {
    const writeFileSyncImpl = vi.fn();
    const ctx = makeContext();
    const step = makeDevHarnessDependencyAuthStep("operator-gh-token", {
      writeFileSyncImpl,
      spawnSyncImpl: vi.fn().mockReturnValue({ status: 0, stdout: Buffer.from(""), stderr: Buffer.from("") }),
    });

    await step.run(ctx, {}, noopReporter);

    expect(writeFileSyncImpl).toHaveBeenCalledTimes(1);
    const [writtenPath, writtenData] = writeFileSyncImpl.mock.calls[0];
    expect(writtenPath).toBe(process.env.GIT_DEPENDENCY_TOKEN_FILE);
    expect(JSON.parse(writtenData)).toEqual({ token: "operator-gh-token", expires_at: null });
  });

  it("registers the git credential helper via spawnSync, mirroring dependencyAuthStep", async () => {
    const spawnCalls: Array<{ cmd: string; args: string[] }> = [];
    const spawnSyncImpl = vi.fn().mockImplementation((cmd: string, args: string[]) => {
      spawnCalls.push({ cmd, args });
      return { status: 0, stdout: Buffer.from(""), stderr: Buffer.from("") };
    });
    const ctx = makeContext();
    const step = makeDevHarnessDependencyAuthStep("operator-gh-token", {
      writeFileSyncImpl: vi.fn(),
      spawnSyncImpl,
      credentialHelperPath: "/opt/ai-implement/git-credential-helper.sh",
    });

    await step.run(ctx, {}, noopReporter);

    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].cmd).toBe("git");
    expect(spawnCalls[0].args).toEqual([
      "config",
      "--global",
      "credential.https://github.com.helper",
      "/opt/ai-implement/git-credential-helper.sh",
    ]);
  });
});

// ── runKgRefresh() with stage configuration (AII-960) ─────────────────────────

import { EXPECTED, NOW, SENTINEL_BEARER, envelopeEnv, fakeClient, makeGrant, makeSnapshot } from "./helpers/fixtures/configured-run.js";
import type { LLMExecutor, PipelineContext } from "../pipeline/types.js";

describe("runKgRefresh stage configuration", () => {
  let tmpDir: string;
  const snap = makeSnapshot();

  beforeEach(() => {
    tmpDir = testDir("kgrun-cfg");
    vi.stubEnv("GITHUB_OWNER", "org");
    vi.stubEnv("GITHUB_REPO", "kg-repo");
    vi.stubEnv("GITHUB_TOKEN", "tok");
    vi.stubEnv("GITHUB_DEFAULT_BRANCH", "main");
    vi.stubEnv("WORKSPACE_DIR", tmpDir);
    for (const k of ["RUNNER_CALLBACK_URL", "RUN_PROGRESS_TOKEN", "RUN_TOKEN", "AI_IMPLEMENT_RUN_CONFIG", "AI_IMPLEMENT_DEP_TOKEN_OVERRIDE"]) vi.stubEnv(k, "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const throwingExecutor = (): LLMExecutor => ({
    invoke: vi.fn<LLMExecutor["invoke"]>(async () => { throw new Error("a model was invoked"); }),
  });

  function steps(seen: { ctx?: PipelineContext; clone: number }, pushError?: Error) {
    return {
      clone: { run: async () => { seen.clone++; return { workspaceDir: tmpDir, repoOwner: "org", repoRepo: "kg-repo", githubToken: "tok", clonedRef: "abc" }; } } as StepModule,
      kgIngest: { run: async (ctx: PipelineContext) => { seen.ctx = ctx; return { statsFile: null }; } } as StepModule,
      kgSnapshotPush: makeStepModule({ snapshotPushed: true, commitSha: "sha" }, pushError),
    };
  }

  const stub = (env: Record<string, string>) => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  };

  it("fails before clone and ingest on a malformed configured envelope, with fixed text and no env fallback", async () => {
    const bad = Buffer.from(JSON.stringify({ v: 1, issue: { id: "i", identifier: "K-1", title: "t", description: "d" }, agentConfig: { snapshotId: SENTINEL_BEARER } })).toString("base64");
    vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", bad);
    const seen = { clone: 0 } as { ctx?: PipelineContext; clone: number };
    const exec = throwingExecutor();
    const err = await runKgRefresh({ workspaceDir: tmpDir, stepsOverride: steps(seen), llmExecutor: exec, reporter: { report: async () => undefined } }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("Configured run rejected before execution: snapshot_incomplete");
    expect(seen.clone).toBe(0);
    expect(seen.ctx).toBeUndefined();
    expect(exec.invoke).not.toHaveBeenCalled();
  });

  it.each([
    ["a snapshot without a grant", () => envelopeEnv(snap, undefined)],
    ["a grant without a snapshot", () => envelopeEnv(undefined, makeGrant(snap))],
    ["an expired grant", () => envelopeEnv(snap, makeGrant(snap, { expiresAt: NOW }))],
  ])("rejects %s before clone, with an injected executor never called", async (_label, env) => {
    stub(env());
    const seen = { clone: 0 } as { ctx?: PipelineContext; clone: number };
    const exec = throwingExecutor();
    const client = fakeClient();
    await expect(
      runKgRefresh({ workspaceDir: tmpDir, stepsOverride: steps(seen), llmExecutor: exec, reporter: { report: async () => undefined }, configured: { modelAuthClient: client, now: () => NOW } }),
    ).rejects.toThrow(/Configured run rejected before execution/);
    expect(seen.clone).toBe(0);
    expect(exec.invoke).not.toHaveBeenCalled();
    expect(client.checkout).not.toHaveBeenCalled();
  });

  it("carries the snapshot into the context, invokes zero models on the deterministic rail, and disposes", async () => {
    stub(envelopeEnv(snap, makeGrant(snap)));
    const seen = { clone: 0 } as { ctx?: PipelineContext; clone: number };
    const exec = throwingExecutor();
    const client = fakeClient();
    const result = await runKgRefresh({
      workspaceDir: tmpDir, stepsOverride: steps(seen), llmExecutor: exec, reporter: { report: async () => undefined },
      configured: { modelAuthClient: client, now: () => NOW },
    });
    expect(result.exitCode).toBe(0);
    expect(seen.clone).toBe(1);
    expect(seen.ctx!.data.agentConfig).toEqual(snap);
    expect(seen.ctx!.llmExecutor).not.toBe(exec);
    expect(JSON.stringify(seen.ctx!.data)).not.toContain(SENTINEL_BEARER);
    expect(exec.invoke).not.toHaveBeenCalled();
    expect(client.checkout).not.toHaveBeenCalled();
    expect(client.invoke).not.toHaveBeenCalled();
    expect(client.dispose).toHaveBeenCalledTimes(1);
  });

  it("applies the selected stage settings to a model-driven repair call through the context executor", async () => {
    stub(envelopeEnv(snap, makeGrant(snap)));
    const client = fakeClient();
    const claude = makeExecutor();
    const result = await runKgRefresh({
      workspaceDir: tmpDir, llmExecutor: claude, reporter: { report: async () => undefined },
      configured: { modelAuthClient: client, now: () => NOW },
      stepsOverride: {
        clone: makeStepModule({ workspaceDir: tmpDir }),
        kgIngest: { run: async (ctx: PipelineContext) => { await ctx.llmExecutor.invoke({ prompt: "repair", model: "caller", agentStage: "review" }); return {}; } },
        kgSnapshotPush: makeStepModule({ snapshotPushed: true }),
      },
    });
    expect(result.exitCode).toBe(0);
    expect(vi.mocked(claude.invoke).mock.calls[0][0].model).toBe("claude-review");
    expect(client.checkout).toHaveBeenCalledTimes(1);
    expect(client.finish).toHaveBeenCalledWith("p-rev", "completed");
    expect(client.dispose).toHaveBeenCalledTimes(1);
  });

  it("finishes as failed when a step fails", async () => {
    stub(envelopeEnv(snap, makeGrant(snap)));
    const client = fakeClient();
    const seen = { clone: 0 } as { ctx?: PipelineContext; clone: number };
    const result = await runKgRefresh({
      workspaceDir: tmpDir, stepsOverride: steps(seen, new Error("push failed")), reporter: { report: async () => undefined },
      configured: { modelAuthClient: client, now: () => NOW },
    });
    expect(result.exitCode).toBe(1);
    expect(client.dispose).toHaveBeenCalledTimes(1);
  });

  it("keeps the warn-and-continue behavior for a legacy malformed envelope and for no envelope", async () => {
    vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", "%%%not-an-envelope");
    const seen = { clone: 0 } as { ctx?: PipelineContext; clone: number };
    const exec = throwingExecutor();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const r1 = await runKgRefresh({ workspaceDir: tmpDir, stepsOverride: steps(seen), llmExecutor: exec, reporter: { report: async () => undefined } });
    expect(r1.exitCode).toBe(0);
    expect(warn).toHaveBeenCalled();
    expect(seen.ctx!.llmExecutor).toBe(exec);
    expect(seen.ctx!.data.agentConfig).toBeUndefined();
    vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", "");
    const seen2 = { clone: 0 } as { ctx?: PipelineContext; clone: number };
    const r2 = await runKgRefresh({ workspaceDir: tmpDir, stepsOverride: steps(seen2), llmExecutor: exec, reporter: { report: async () => undefined } });
    expect(r2.exitCode).toBe(0);
    expect(seen2.ctx!.llmExecutor).toBe(exec);
    expect(exec.invoke).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("base-mode runner", () => {
  it("preserves every base field through the envelope and input resolver", () => {
    const fields = { baseline: { parts: { "a.nt": 100 }, at: 123, triggerId: "last-load" }, kgBaseMode: true as const, kgNamespace: "https://kg.example/", kgCodeRepo: "acme/code", kgGraphName: "graph", kgGraphLabel: "Graph", kgStardogDb: "database" };
    // The builder does not take the count (the workflow adds it after the envelope), so spread it over the built config.
    const encoded = encodeRunConfig({ ...buildKgRefreshRunConfig({ kgSourceRepo: "acme/code", issueIdentifier: "KG", ...fields }), kgServedTriples: 1234 });
    expect(decodeRunConfig(encoded)).toMatchObject({ ...fields, kgServedTriples: 1234 });
    expect(resolveKgRefreshInputs({ AI_IMPLEMENT_RUN_CONFIG: encoded, GITHUB_OWNER: "acme", GITHUB_REPO: "code", GITHUB_TOKEN: "token" })).toMatchObject({ ...fields, kgServedTriples: 1234 });
  });
  it("puts kgServedTriples from the envelope into the pipeline context", async () => {
    const dir = testDir("served-triples-context");
    vi.stubEnv("GITHUB_OWNER", "acme");
    vi.stubEnv("GITHUB_REPO", "kg");
    vi.stubEnv("GITHUB_TOKEN", "token");
    // 0 is a real count (an empty database), so it must survive as 0 and not read as absent.
    vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", encodeRunConfig({ ...buildKgRefreshRunConfig({ kgSourceRepo: "acme/kg", issueIdentifier: "KG", kgBaseMode: true }), kgServedTriples: 0 }));
    let seen: number | undefined;
    try {
      const result = await runKgRefresh({
        workspaceDir: dir, reporter: noopReporter,
        stepsOverride: {
          clone: makeStepModule({ workspaceDir: dir }),
          dependencyAuth: makeStepModule({ acquired: false }),
          kgScopeReconcile: makeStepModule(), kgTrackerData: makeStepModule(), kgIngest: makeStepModule(),
          kgSnapshotPush: { run: async (ctx: PipelineContext) => { seen = ctx.data.kgServedTriples; return { snapshotPushed: false }; } },
        },
      });
      expect(result.exitCode).toBe(0);
      expect(seen).toBe(0);
    } finally { vi.unstubAllEnvs(); }
  });
  it("ingests with the baked venv and no embeddings or dependency installation", async () => {
    const workspaceDir = "/base-workspace";
    const spawnImpl = vi.fn(() => makeFakeProcess(0, ['{"quads":1}']) as unknown as ChildProcess);
    const rmSyncImpl = vi.fn();
    const cpSyncImpl = vi.fn();
    await kgIngestStep.run(makeContext(), {
      workspaceDir,
      kgBaseMode: true,
      codeRepoDir: join(workspaceDir, "code-repo"),
      reposRootDir: join(workspaceDir, "repos"),
      ghToken: "test-token",
      spawnImpl,
      mkdirSyncImpl: () => {},
      writeFileSyncImpl: () => {},
      existsSyncImpl: (p) => [
        "/opt/kg-base/kg_ingest",
        join(workspaceDir, "kg_ingest"),
        join(workspaceDir, "tracker-data.json"),
      ].includes(p),
      rmSyncImpl,
      cpSyncImpl,
    }, noopReporter);
    expect(spawnImpl).toHaveBeenCalledExactlyOnceWith(join(workspaceDir, ".venv/bin/python"),
      ["-m", "kg_ingest", "refresh", "--no-embed", "--code-repo", join(workspaceDir, "code-repo"),
        "--repos-root", join(workspaceDir, "repos"), "--tracker-data", join(workspaceDir, "tracker-data.json")],
      { cwd: workspaceDir, stdio: ["ignore", "pipe", "pipe"], env: expect.objectContaining({ GH_TOKEN: "test-token" }) });
    expect(rmSyncImpl).not.toHaveBeenCalled();
    expect(cpSyncImpl).not.toHaveBeenCalled();
  });
  it.each(["clean", "warnings"] as const)("reports a %s base snapshot without git, PR APIs, embeddings or a stamp file", async verdict => {
    const api = fakeFetch({}).install();
    const dir = testDir("base-snapshot");
    mkdirSync(join(dir, "snapshot/parts"), { recursive: true });
    writeFileSync(join(dir, "snapshot/parts/a.nt"), "<s> <p> <o> .\n");
    const log = vi.spyOn(console, "log");
    const git = vi.mocked(runGit);
    git.mockClear();
    const ctx = makeContext({ baseline: { parts: { "a.nt": 1 }, at: 123, triggerId: "last-load" }, kgBaseMode: true, kgRunStartedAt: Date.parse("2026-11-20T12:34:56Z") });
    if (verdict === "warnings") ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 0, failedTeams: ["EMPTY"] });
    vi.mocked(sendStardogPackage).mockClear();
    const result = await kgSnapshotPushStep.run(ctx, { workspaceDir: dir, githubToken: "unused", defaultBranch: "main", clonedRef: "not-a-git-repository" }, noopReporter);
    expect(result).toMatchObject({ snapshotPushed: false, prNumber: null, guardVerdict: verdict });
    expect(sendStardogPackage).toHaveBeenCalledOnce();
    expect(api.calls).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("20261120T123456Z"));
    expect(git).not.toHaveBeenCalled();
    git.mockClear();
    log.mockRestore();
  });
  it("reconciles base identity before additions, preserving nested metadata", async () => {
    const dir = testDir("base-scope");
    writeFileSync(join(dir, "sources.yml"), "namespace: old\ncode_repo:\n  slug: old/code\n  path: code-repo\n  doc_globs: ['**/*.md']\nknowledge_graph:\n  name: old\n  label: Old\n  group: group\n  questions: [why]\n");
    vi.stubEnv("RUN_PROGRESS_TOKEN", "progress");
    try {
      const inputs = { workspaceDir: dir, kgBaseMode: true, kgNamespace: "https://new/", kgCodeRepo: "acme/code", kgGraphName: "new", kgGraphLabel: "New", callbackUrl: "https://orch", fetchImpl: (async () => new Response("[]")) as typeof fetch };
      await kgScopeReconcileStep.run(makeContext(), inputs, noopReporter);
      expect(parseDocument(readFileSync(join(dir, "sources.yml"), "utf8")).toJS()).toMatchObject({ namespace: "https://new/", code_repo: { slug: "acme/code", path: "code-repo", doc_globs: ["**/*.md"] }, knowledge_graph: { name: "new", label: "New", group: "group", questions: ["why"] } });
      await expect(kgScopeReconcileStep.run(makeContext(), { ...inputs, fetchImpl: (async () => new Response("failure", { status: 500 })) as typeof fetch }, noopReporter)).rejects.toThrow("base-mode scope fetch failed");
    } finally { vi.unstubAllEnvs(); }
  });
});


describe("base-mode snapshot guard failures", () => {
  it.each(["held", "refused"])("%s without git or a PR", async verdict => {
    const api = fakeFetch({}).install();
    const dir = testDir("base-guard");
    if (verdict === "held") {
      mkdirSync(join(dir, "snapshot/parts"), { recursive: true });
      writeFileSync(join(dir, "snapshot/parts/a.nt"), "<s> <p> <o> .\n");
    }
    const ctx = makeContext({ kgBaseMode: true, kgRunStartedAt: Date.parse("2026-11-20T12:34:56Z") });
    ctx.setOutputs("kg-ingest", { sourceResults: [{ source: "code", kind: "code", status: "failed", reason: "fetch failed", counts: {} }] });
    const git = vi.mocked(runGit);
    git.mockClear();
    try {
      await expect(kgSnapshotPushStep.run(ctx, { workspaceDir: dir, githubToken: "unused", defaultBranch: "main", clonedRef: "not-a-repo" }, noopReporter)).rejects.toMatchObject({ code: verdict === "held" ? "KG_SNAPSHOT_HELD" : "KG_SNAPSHOT_MISSING", ...(verdict === "held" ? { prNumber: null, commitSha: null, cause: "source-failed", acceptBlocked: true } : {}) });
      expect(git).not.toHaveBeenCalled();
      expect(api.calls).toEqual([]);
    } finally { git.mockClear(); }
  });
});


describe("base scope reconcile failure contracts", () => {
  afterEach(() => vi.unstubAllEnvs());
  function inputs() {
    const workspaceDir = testDir("scope-contract");
    writeFileSync(join(workspaceDir, "sources.yml"), "code_repo:\n  slug: old/code\n  path: code-repo\n");
    return { workspaceDir, kgBaseMode: true, kgNamespace: "https://new/", kgCodeRepo: "acme/code", kgGraphName: "graph", kgGraphLabel: "Graph", callbackUrl: "https://orch" };
  }
  it.each(["callback", "token"])("fails base mode with a missing %s before fetching", async missing => {
    vi.stubEnv("RUN_PROGRESS_TOKEN", missing === "token" ? "" : "progress");
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(kgScopeReconcileStep.run(makeContext(), { ...inputs(), callbackUrl: missing === "callback" ? null : "https://orch", fetchImpl }, noopReporter)).rejects.toThrow(missing === "callback" ? "requires a callback URL" : "requires RUN_PROGRESS_TOKEN");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it("keeps customer scope-fetch failures as a skip", async () => {
    vi.stubEnv("RUN_PROGRESS_TOKEN", "progress");
    const input = inputs();
    const before = readFileSync(join(input.workspaceDir, "sources.yml"), "utf8");
    const api = fakeFetch({ "POST /api/runner/kg-scope": { status: 500 } });
    expect(await kgScopeReconcileStep.run(makeContext(), { ...input, kgBaseMode: false, fetchImpl: api.fetch }, noopReporter)).toMatchObject({ mappedProjectCount: 0, addedRepos: 0 });
    expect(api.calls).toHaveLength(1);
    expect(readFileSync(join(input.workspaceDir, "sources.yml"), "utf8")).toBe(before);
  });
  it("leaves an absent knowledge_graph block absent while writing base identity", async () => {
    vi.stubEnv("RUN_PROGRESS_TOKEN", "progress");
    const input = inputs();
    const api = fakeFetch({ "POST /api/runner/kg-scope": { json: [] } });
    await kgScopeReconcileStep.run(makeContext(), { ...input, fetchImpl: api.fetch }, noopReporter);
    const written = parseDocument(readFileSync(join(input.workspaceDir, "sources.yml"), "utf8")).toJS();
    expect(written).toMatchObject({ namespace: "https://new/", code_repo: { slug: "acme/code", path: "code-repo" } });
    expect(written).not.toHaveProperty("knowledge_graph");
  });
});


describe("base snapshot baseline", () => {
  it.each(["issue.nt", "comment.nt"])("refuses missing %s when the tracker fetch fails without a named team", async part => {
    const dir = testDir("baseline-missing-tracker");
    mkdirSync(join(dir, "snapshot/parts"), { recursive: true });
    writeFileSync(join(dir, "snapshot/parts/other.nt"), "triple\n");
    const ctx = makeContext({ kgBaseMode: true, baseline: { parts: { [part]: 10 }, at: 123, triggerId: "last" } });
    ctx.setOutputs("kg-tracker-data", { fetched: false, issueCount: 0, failedTeams: [] });
    vi.mocked(sendStardogPackage).mockClear();
    const error = await kgSnapshotPushStep.run(ctx, { workspaceDir: dir, githubToken: "", defaultBranch: "main", clonedRef: "ignored" }, noopReporter).catch(error => error);
    expect(error).toBeInstanceOf(KgSnapshotTrackerRegressionError);
    expect(error).not.toBeInstanceOf(KgSnapshotHeldError);
    expect(error.message).toContain(`${part}: missing (was 10 lines)`);
    expect(error.partTable).toContainEqual({ part, prev: "10", new: "missing" });
    expect(sendStardogPackage).not.toHaveBeenCalled();
  });

  it("holds a present but smaller tracker part after an unnamed tracker fetch failure", async () => {
    const dir = testDir("baseline-tracker-shrink");
    mkdirSync(join(dir, "snapshot/parts"), { recursive: true });
    writeFileSync(join(dir, "snapshot/parts/issue.nt"), "triple\n".repeat(9));
    const ctx = makeContext({ kgBaseMode: true, baseline: { parts: { "issue.nt": 10 }, at: 123, triggerId: "last" } });
    ctx.setOutputs("kg-tracker-data", { fetched: false, issueCount: 0, failedTeams: [] });
    vi.mocked(sendStardogPackage).mockClear();
    await expect(kgSnapshotPushStep.run(ctx, { workspaceDir: dir, githubToken: "", defaultBranch: "main", clonedRef: "ignored" }, noopReporter)).rejects.toMatchObject({ code: "KG_SNAPSHOT_HELD", cause: "tracker-missing", acceptBlocked: false });
    expect(sendStardogPackage).toHaveBeenCalledOnce();
  });

  it.each([true, false])("publishes a first load with no failed source or team (dryRun=%s)", async dryRun => {
    const dir = testDir("baseline-first-load");
    mkdirSync(join(dir, "snapshot/parts"), { recursive: true });
    writeFileSync(join(dir, "snapshot/parts/issue.nt"), "triple\n");
    const ctx = makeContext({ kgBaseMode: true });
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 1 });
    const send = vi.mocked(sendStardogPackage);
    send.mockClear();
    const result = await kgSnapshotPushStep.run(ctx, { workspaceDir: dir, githubToken: "", defaultBranch: "main", clonedRef: "ignored", dryRun }, noopReporter);
    expect(result).toMatchObject({ guardVerdict: "clean", partTable: [{ part: "issue.nt", prev: "missing", new: "1" }] });
    expect(send).toHaveBeenCalledTimes(dryRun ? 0 : 1);
  });

  it.each([["zero", 0], ["absent", undefined]] as const)("does not hold a live first load when kgServedTriples is %s", async (_label, served) => {
    const dir = testDir("baseline-served-empty");
    mkdirSync(join(dir, "snapshot/parts"), { recursive: true });
    writeFileSync(join(dir, "snapshot/parts/issue.nt"), "triple\n");
    const ctx = makeContext({ kgBaseMode: true, ...(served === undefined ? {} : { kgServedTriples: served }) });
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 1 });
    const send = vi.mocked(sendStardogPackage);
    send.mockClear();
    expect(await kgSnapshotPushStep.run(ctx, { workspaceDir: dir, githubToken: "", defaultBranch: "main", clonedRef: "ignored" }, noopReporter))
      .toMatchObject({ guardVerdict: "clean", partTable: [{ part: "issue.nt", prev: "missing", new: "1" }] });
    expect(send).toHaveBeenCalledOnce();
  });

  it("holds a live first load when the database already holds triples, and lets Accept through", async () => {
    const dir = testDir("baseline-served-nonempty");
    mkdirSync(join(dir, "snapshot/parts"), { recursive: true });
    writeFileSync(join(dir, "snapshot/parts/issue.nt"), "triple\n".repeat(3));
    const ctx = makeContext({ kgBaseMode: true, kgServedTriples: 987654 });
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 3 });
    const send = vi.mocked(sendStardogPackage);
    send.mockClear();
    const log = vi.spyOn(console, "log");
    try {
      const error = await kgSnapshotPushStep.run(ctx, { workspaceDir: dir, githubToken: "", defaultBranch: "main", clonedRef: "ignored" }, noopReporter).catch(e => e);
      expect(error).toBeInstanceOf(KgSnapshotHeldError);
      expect(error).toMatchObject({ code: "KG_SNAPSHOT_HELD", cause: "no-baseline", acceptBlocked: false });
      expect(error.message).toContain("987654");
      expect(error.message).toContain("no earlier load is stored to compare with");
      // The package is sent, so Accept has something to import.
      expect(send).toHaveBeenCalledOnce();
      const report = log.mock.calls.map(args => args.join(" ")).find(line => line.includes("Guard verdict")) ?? "";
      expect(report).toContain("Stardog already holds a graph and no earlier load is stored to compare with");
      expect(report).not.toContain("a shrink waits");
    } finally { log.mockRestore(); }
  });

  it("holds a no-baseline run as tracker-missing first when a tracker team failed, blocking Accept", async () => {
    const dir = testDir("baseline-served-tracker");
    mkdirSync(join(dir, "snapshot/parts"), { recursive: true });
    writeFileSync(join(dir, "snapshot/parts/issue.nt"), "triple\n");
    const ctx = makeContext({ kgBaseMode: true, kgServedTriples: 987654 });
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 1, failedTeams: ["AII"] });
    const send = vi.mocked(sendStardogPackage);
    send.mockClear();
    const error = await kgSnapshotPushStep.run(ctx, { workspaceDir: dir, githubToken: "", defaultBranch: "main", clonedRef: "ignored" }, noopReporter).catch(e => e);
    expect(error).toBeInstanceOf(KgSnapshotHeldError);
    expect(error).toMatchObject({ code: "KG_SNAPSHOT_HELD", cause: "tracker-missing", acceptBlocked: true });
    expect(error.message).toContain("AII");
    expect(send).toHaveBeenCalledOnce();
  });

  it("does not hold a dry run when the database already holds triples, and sends no package", async () => {
    const dir = testDir("baseline-served-dry");
    mkdirSync(join(dir, "snapshot/parts"), { recursive: true });
    writeFileSync(join(dir, "snapshot/parts/issue.nt"), "triple\n");
    const ctx = makeContext({ kgBaseMode: true, kgServedTriples: 987654 });
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 1 });
    const send = vi.mocked(sendStardogPackage);
    send.mockClear();
    expect(await kgSnapshotPushStep.run(ctx, { workspaceDir: dir, githubToken: "", defaultBranch: "main", clonedRef: "ignored", dryRun: true }, noopReporter))
      .toMatchObject({ guardVerdict: "clean" });
    expect(send).not.toHaveBeenCalled();
  });

  it("does not hold a first load whose tracker fetch reported no named team", async () => {
    const dir = testDir("baseline-first-load-unfetched");
    mkdirSync(join(dir, "snapshot/parts"), { recursive: true });
    writeFileSync(join(dir, "snapshot/parts/issue.nt"), "triple\n");
    const ctx = makeContext({ kgBaseMode: true });
    ctx.setOutputs("kg-tracker-data", { fetched: false, issueCount: 0, failedTeams: [] });
    const send = vi.mocked(sendStardogPackage);
    send.mockClear();
    expect(await kgSnapshotPushStep.run(ctx, { workspaceDir: dir, githubToken: "", defaultBranch: "main", clonedRef: "ignored" }, noopReporter))
      .toMatchObject({ guardVerdict: "clean", partTable: [{ part: "issue.nt", prev: "missing", new: "1" }] });
    expect(send).toHaveBeenCalledOnce();
  });

  it("holds a first load for a failed team and a failed source, naming both", async () => {
    const dir = testDir("baseline-first-load-team-and-source");
    mkdirSync(join(dir, "snapshot/parts"), { recursive: true });
    writeFileSync(join(dir, "snapshot/parts/issue.nt"), "triple\n");
    const ctx = makeContext({ kgBaseMode: true });
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 1, failedTeams: ["AII"] });
    ctx.setOutputs("kg-ingest", { sourceResults: [{ source: "docs", kind: "docs", status: "failed", reason: "fetch failed", counts: {} }] });
    const send = vi.mocked(sendStardogPackage);
    send.mockClear();
    const error = await kgSnapshotPushStep.run(ctx, { workspaceDir: dir, githubToken: "", defaultBranch: "main", clonedRef: "ignored" }, noopReporter).catch(error => error);
    expect(error).toMatchObject({ code: "KG_SNAPSHOT_HELD", cause: "tracker-missing", acceptBlocked: true });
    expect(error.message).toContain("AII");
    expect(error.message).toContain("docs");
    expect(send).toHaveBeenCalledOnce();
  });

  it("does not hold a dry-run first load with a failed team, and sends no package", async () => {
    const dir = testDir("baseline-first-load-dry-team");
    mkdirSync(join(dir, "snapshot/parts"), { recursive: true });
    writeFileSync(join(dir, "snapshot/parts/issue.nt"), "triple\n");
    const ctx = makeContext({ kgBaseMode: true });
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 1, failedTeams: ["AII"] });
    const send = vi.mocked(sendStardogPackage);
    send.mockClear();
    const result = await kgSnapshotPushStep.run(ctx, { workspaceDir: dir, githubToken: "", defaultBranch: "main", clonedRef: "ignored", dryRun: true }, noopReporter);
    expect(result).toMatchObject({ guardVerdict: "warnings", warnings: [expect.stringContaining("AII")] });
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    { previous: undefined, count: 4, team: false, cause: undefined, blocked: false },
    { previous: undefined, count: 4, team: true, cause: "tracker-missing", blocked: true },
    { previous: undefined, count: 4, team: "skipped", cause: "tracker-missing", blocked: true },
    { previous: 10, count: 4, team: false, cause: "shrink", blocked: false },
    { previous: 10, count: 9, team: false, cause: undefined, blocked: false },
    { previous: 10, count: 9, team: true, cause: "tracker-missing", blocked: true },
  ])("compares numeric counts: %j", async ({ previous, count, team, cause, blocked }) => {
    const dir = testDir("baseline-guard");
    mkdirSync(join(dir, "snapshot/parts"), { recursive: true });
    writeFileSync(join(dir, "snapshot/parts/issue.00.nt"), "triple\n".repeat(count - 1));
    writeFileSync(join(dir, "snapshot/parts/issue.01.nt"), "triple\n");
    writeFileSync(join(dir, "snapshot/parts/new.nt"), "new\n");
    const ctx = makeContext({ kgBaseMode: true, ...(previous === undefined ? {} : { baseline: { parts: { "issue.nt": previous }, at: 123, triggerId: "last" } }) });
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 0, failedTeams: team === true ? ["X"] : [], teamResults: team === "skipped" ? [{ source: "tracker:X", kind: "tracker", status: "skipped", counts: {} }] : [] });
    const git = vi.mocked(runGit);
    git.mockClear();
    vi.mocked(sendStardogPackage).mockClear();
    const run = kgSnapshotPushStep.run(ctx, { workspaceDir: dir, githubToken: "", defaultBranch: "main", clonedRef: "ignored" }, noopReporter);
    if (cause) await expect(run).rejects.toMatchObject({ code: "KG_SNAPSHOT_HELD", cause, acceptBlocked: blocked, partCounts: { "issue.nt": count, "new.nt": 1 }, ...(cause === "tracker-missing" && previous === undefined ? { message: expect.stringContaining("X") } : {}) });
    else expect(await run).toMatchObject({ guardVerdict: "clean", partCounts: { "issue.nt": count, "new.nt": 1 } });
    expect(sendStardogPackage).toHaveBeenCalledOnce();
    expect(git).not.toHaveBeenCalled();
  });
  it.each([false, true])("refuses a missing previous part and holds tracker shrink (tracker=%s)", async tracker => {
    const dir = testDir("baseline-missing");
    mkdirSync(join(dir, "snapshot/parts"), { recursive: true });
    writeFileSync(join(dir, "snapshot/parts/other.nt"), "triple\n");
    if (tracker) writeFileSync(join(dir, "snapshot/parts/issue.nt"), "triple\n".repeat(9));
    const ctx = makeContext({ kgBaseMode: true, baseline: { parts: { "issue.nt": 10 }, at: 123, triggerId: "last" } });
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 2 });
    await expect(kgSnapshotPushStep.run(ctx, { workspaceDir: dir, githubToken: "", defaultBranch: "main", clonedRef: "ignored" }, noopReporter)).rejects.toMatchObject({ code: tracker ? "KG_SNAPSHOT_HELD" : "KG_SNAPSHOT_TRACKER_REGRESSION" });
  });
});

describe("Stardog package guard integration", () => {
  it.each(["clean", "warnings", "held", "refused", "dry-run"])("publishes only accepted live base guards: %s", async verdict => {
    const dir = testDir("package-guard");
    mkdirSync(join(dir, "snapshot/parts"), { recursive: true });
    writeFileSync(join(dir, "snapshot/parts/a.nt"), "<s> <p> <o> .\n");
    writeFileSync(join(dir, "snapshot/embeddings.npz"), "binary");
    writeFileSync(join(dir, "snapshot/embeddings.stamp"), "2026-11-20T12:34:56Z");
    const ctx = makeContext({ kgBaseMode: true, kgStardogDb: "envelope-db",
      baseline: { parts: verdict === "refused" ? { "missing.nt": 10 } : { "a.nt": verdict === "held" ? 10 : 1 }, at: 123, triggerId: "last" } });
    ctx.setOutputs("kg-tracker-data", { fetched: true, issueCount: 0, ...(verdict === "warnings" ? { failedTeams: ["EMPTY"] } : {}) });
    const send = vi.mocked(sendStardogPackage);
    send.mockClear();
    let finish!: () => void;
    const pendingSend = new Promise<void>(resolve => { finish = resolve; });
    let started!: () => void;
    const startedSend = new Promise<void>(resolve => { started = resolve; });
    send.mockImplementationOnce(async () => { started(); await pendingSend; });
    let settled = false;
    const run = kgSnapshotPushStep.run(ctx, { workspaceDir: dir, githubToken: "", defaultBranch: "main", clonedRef: "unknown", callbackUrl: "https://orch", dryRun: verdict === "dry-run" }, noopReporter)
      .then(value => { settled = true; return { value, error: undefined }; }, error => { settled = true; return { value: undefined, error }; });
    const shouldSend = ["clean", "warnings", "held"].includes(verdict);
    if (shouldSend) {
      await startedSend;
      expect(settled).toBe(false);
      expect(send).toHaveBeenCalledWith({ workspaceDir: dir, kgStardogDb: "envelope-db", callbackUrl: "https://orch" });
      finish();
    }
    const result = await run;
    if (verdict === "held") expect(result.error).toBeInstanceOf(KgSnapshotHeldError);
    else if (verdict === "refused") expect(result.error).toBeInstanceOf(KgSnapshotTrackerRegressionError);
    else expect(result.error).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(shouldSend ? 1 : 0);
    send.mockReset();
    send.mockResolvedValue(undefined);
  });
});

describe("orchestrator sources document", () => {
  const document = "# authoritative\nnamespace: https://stored/\ncode_repo:\n  slug: acme/code\n";

  it.each([false, true])("carries the document through the actual runner context (base=%s)", async kgBaseMode => {
    const dir = testDir("document-runner");
    vi.stubEnv("GITHUB_OWNER", "acme");
    vi.stubEnv("GITHUB_REPO", "kg");
    vi.stubEnv("GITHUB_TOKEN", "token");
    vi.stubEnv("AI_IMPLEMENT_RUN_CONFIG", dispatchedRunConfig({ kgSourcesYml: document, ...(kgBaseMode ? { kgBaseMode: true } : {}) }));
    const seen: string[] = [];
    try {
      const result = await runKgRefresh({
        workspaceDir: dir, reporter: noopReporter,
        stepsOverride: {
          clone: makeStepModule({ workspaceDir: dir }),
          dependencyAuth: makeStepModule({ acquired: false }),
          kgScopeReconcile: { run: async (ctx, inputs) => {
            expect(inputs.kgSourcesYml).toBe(document);
            seen.push(ctx.data.kgSourcesYml!);
            return {};
          } },
          kgTrackerData: makeStepModule(), kgIngest: makeStepModule(),
          kgSnapshotPush: makeStepModule({ snapshotPushed: false }),
        },
      });
      expect(result.exitCode).toBe(0);
      expect(seen).toEqual([document]);
    } finally { vi.unstubAllEnvs(); }
  });
  it("keeps an existing document graph map instead of the template map", async () => {
    const dir = testDir("document-graph");
    writeFileSync(join(dir, "sources.yml"), "knowledge_graph: { group: template }\n");
    vi.stubEnv("RUN_PROGRESS_TOKEN", "token");
    try {
      await kgScopeReconcileStep.run(makeContext(), {
        workspaceDir: dir, kgSourcesYml: document + "knowledge_graph: { name: stored, label: Stored, group: document }\n",
        kgBaseMode: true, kgNamespace: "https://new/", kgCodeRepo: "acme/code", kgGraphName: "new", kgGraphLabel: "New",
        callbackUrl: "https://orch", fetchImpl: (async () => new Response("[]")) as typeof fetch,
      }, noopReporter);
      expect(parseDocument(readFileSync(join(dir, "sources.yml"), "utf8")).toJS().knowledge_graph)
        .toEqual({ name: "new", label: "New", group: "document" });
    } finally { vi.unstubAllEnvs(); }
  });
  it.each([false, true])("resolves and wires the document in both modes (base=%s)", kgBaseMode => {
    const encoded = encodeRunConfig(buildKgRefreshRunConfig({ kgSourceRepo: "acme/kg", issueIdentifier: "KG", kgSourcesYml: document, ...(kgBaseMode ? { kgBaseMode: true } : {}) }));
    const resolved = resolveKgRefreshInputs({ AI_IMPLEMENT_RUN_CONFIG: encoded, GITHUB_OWNER: "acme", GITHUB_REPO: "kg", GITHUB_TOKEN: "token" });
    expect(resolved.kgSourcesYml).toBe(document);
    const pipeline = loadPipelineDefinition("pipelines/kg-refresh.yml", { existsSyncImpl: () => false, readFileSyncImpl: () => KG_REFRESH_PIPELINE_YAML });
    const ctx = makeContext({ kgSourcesYml: resolved.kgSourcesYml });
    ctx.setOutputs("clone", { workspaceDir: "/ws" });
    expect(ctx.resolveInputs(pipeline.steps.find(s => s.id === "kg-scope-reconcile")!.inputs).kgSourcesYml).toBe(document);
  });
  it.each([false, true])("replaces the workspace and adds mapped scope without reporting additions (base=%s)", async kgBaseMode => {
    const dir = testDir("document-scope");
    writeFileSync(join(dir, "sources.yml"), "namespace: old\nknowledge_graph:\n  name: old\n  label: Old\n  group: retained\ntrackers:\n  - team: LOST\n");
    vi.stubEnv("RUN_PROGRESS_TOKEN", "token");
    try {
      const result = await kgScopeReconcileStep.run(makeContext(), {
        workspaceDir: dir, kgSourcesYml: document, kgBaseMode, kgNamespace: "https://new/", kgCodeRepo: "acme/code", kgGraphName: "new", kgGraphLabel: "New", callbackUrl: "https://orch",
        fetchImpl: (async () => new Response(JSON.stringify([{ repo: "acme/extra", teamKey: "NEW", defaultBranch: "main", ticketingProvider: "linear" }]))) as typeof fetch,
      }, noopReporter);
      const raw = readFileSync(join(dir, "sources.yml"), "utf8");
      const parsed = parseDocument(raw).toJS();
      expect(parsed.trackers).toEqual([{ kind: "linear", team: "NEW", tier: "secondary" }]);
      expect(parsed.secondary_repos).toEqual([{ slug: "acme/extra", branch: "main" }]);
      if (kgBaseMode) expect(parsed.knowledge_graph).toEqual({ name: "new", label: "New", group: "retained" });
      else expect(raw).toBe(document + "secondary_repos:\n  - slug: acme/extra\n    branch: main\ntrackers:\n  - kind: linear\n    team: NEW\n    tier: secondary\n");
      expect(result).toEqual({ addedRepos: 0, addedTeams: 0, addedRepoSlugs: [], addedTeamNames: [], mappedProjectCount: 1 });
    } finally { vi.unstubAllEnvs(); }
  });
  it.each([false, true].flatMap(kgBaseMode => ["callback", "token", "http", "throw", "malformed"].map(failure => ({ kgBaseMode, failure }))))("fails document reconciliation on $failure failure (base=$kgBaseMode)", async ({ kgBaseMode, failure }) => {
    const dir = testDir("document-failure");
    vi.stubEnv("RUN_PROGRESS_TOKEN", failure === "token" ? "" : "token");
    try {
      await expect(kgScopeReconcileStep.run(makeContext(), {
        workspaceDir: dir, kgSourcesYml: document, kgBaseMode, callbackUrl: failure === "callback" ? null : "https://orch",
        fetchImpl: (async () => {
          if (failure === "throw") throw new Error("network");
          return failure === "http" ? new Response("", { status: 500 }) : new Response("{}");
        }) as typeof fetch,
      }, noopReporter)).rejects.toThrow(
        failure === "callback" ? "requires a callback URL"
          : failure === "token" ? "requires RUN_PROGRESS_TOKEN"
          : failure === "http" ? "scope fetch failed: HTTP 500"
          : failure === "throw" ? "scope fetch failed: Error: network"
          : "scope fetch failed: Error: invalid scope response",
      );
    } finally { vi.unstubAllEnvs(); }
  });
});
