import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const script = "scripts/test-docker.sh";

function declaredStages(dockerfile: string): string[] {
  return [...dockerfile.matchAll(/^FROM\s+\S+\s+AS\s+(\S+)$/gim)].map((match) => match[1]);
}

/** A FROM target that names an earlier stage, including one built from a build-argument substitution. */
function isStageReference(image: string, stages: string[]): boolean {
  if (stages.includes(image)) return true;
  const substitution = image.indexOf("${");
  if (substitution <= 0) return false;
  const staticPrefix = image.slice(0, substitution);
  return stages.some((stage) => stage.startsWith(staticPrefix));
}

function externalFromImages(dockerfile: string): string[] {
  const stages = declaredStages(dockerfile);
  return [...dockerfile.matchAll(/^FROM\s+(\S+)(?:\s+AS\s+\S+)?$/gim)]
    .map((match) => match[1])
    .filter((image) => !isStageReference(image, stages));
}

describe("Docker test launcher", () => {
  it("passes bash syntax checking", () => {
    const result = spawnSync("bash", ["-n", script]);
    expect(result.status, result.stderr?.toString()).toBe(0);
  });

  it("passes shellcheck when installed", (context) => {
    const result = spawnSync("shellcheck", [script]);
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      context.skip();
      return;
    }
    expect(result.status, result.stderr?.toString()).toBe(0);
  });

  it("is exposed as test:docker", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    expect(pkg.scripts["test:docker"]).toBe(`bash ${script}`);
  });

  it("uses the exact builder image, including its digest", () => {
    const dockerfile = readFileSync("Dockerfile", "utf8");
    const builder = dockerfile.match(/^FROM (\S+) AS builder$/m)?.[1];
    expect(builder).toMatch(/^\$\{BASE_REGISTRY\}\/library\/node:24\..+@sha256:[a-f0-9]{64}$/);
    // The launcher runs `docker run`, which does not expand build arguments, so it
    // must keep the plain image reference and stay pinned to the same tag and digest.
    const builderImage = builder?.replace(/^\$\{BASE_REGISTRY\}\/library\//, "");
    expect(builderImage).toMatch(/^node:24\..+@sha256:[a-f0-9]{64}$/);
    const launcher = readFileSync(script, "utf8");
    expect(launcher.match(/^image='([^']+)'$/m)?.[1]).toBe(builderImage);
  });

  it.each(["Dockerfile", "Dockerfile.session"])(
    "%s names every external base image through BASE_REGISTRY",
    (path) => {
      const images = externalFromImages(readFileSync(path, "utf8"));
      // A non-zero count per file: a pattern that matches nothing must not pass.
      expect(images).toHaveLength(2);
      for (const image of images) {
        expect(image).toMatch(/^\$\{BASE_REGISTRY\}\/library\/node:/);
      }
    },
  );

  it.each(["Dockerfile", "Dockerfile.session"])(
    "%s declares the docker.io default before the first FROM",
    (path) => {
      const dockerfile = readFileSync(path, "utf8");
      const declaration = dockerfile.search(/^ARG BASE_REGISTRY=docker\.io$/m);
      const firstFrom = dockerfile.search(/^FROM\s/m);
      expect(declaration).toBeGreaterThan(-1);
      expect(declaration).toBeLessThan(firstFrom);
    },
  );

  it("Dockerfile.session carries no Dockerfile frontend directive", () => {
    expect(readFileSync("Dockerfile.session", "utf8")).not.toMatch(/^#\s*syntax=/m);
  });

  it("Dockerfile stamps the runner image it pairs with", () => {
    const dockerfile = readFileSync("Dockerfile", "utf8");
    const lastFrom = Math.max(
      ...[...dockerfile.matchAll(/^FROM\s/gm)].map((match) => match.index ?? 0),
    );
    const runnerImageArg = dockerfile.search(/^ARG RUNNER_IMAGE=$/m);
    expect(runnerImageArg).toBeGreaterThan(lastFrom);
    const stamp = dockerfile.search(/AI_IMPLEMENT_FLY_RUNNER_IMAGE=\$RUNNER_IMAGE/);
    expect(stamp).toBeGreaterThan(runnerImageArg);
  });

  it("rejects unknown suites before checking Docker", () => {
    const result = spawnSync("/bin/bash", [script, "unknown"], { env: { PATH: "" } });
    // Use an absolute bash path because the intentionally empty PATH hides Docker.
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr.toString()).toContain("Unknown suite: unknown");
  });
});
