import { describe, it, expect } from "vitest";
import {
  buildReferenceReposSection,
  githubRepoParts,
  normalizeGitHubRepo,
  normalizeReferenceRepos,
  type ReferenceRepoResult,
  type ReferenceReposReader,
} from "../reference-repos.js";

describe("buildReferenceReposSection", () => {
  const arrived: ReferenceRepoResult = { repo: "https://github.com/acme/orchestrator", path: "orchestrator-source", ref: "v2.0.1", arrived: true };
  const missed: ReferenceRepoResult = { repo: "https://github.com/acme/private", path: "private-source", ref: "main", arrived: false, cause: "no-auth" };

  it("names each arrived repository's path and the ref it was cloned at", () => {
    const section = buildReferenceReposSection([arrived], "implementation");
    expect(section).toContain("`https://github.com/acme/orchestrator` at `v2.0.1`");
    expect(section).toContain("`orchestrator-source`");
  });

  it("names the default branch for an entry that declares no ref", () => {
    // No `ref` key at all, as normalizeReferenceRepos stores an entry that declares none.
    const section = buildReferenceReposSection([{ repo: arrived.repo, path: arrived.path, arrived: true }], "implementation");
    expect(section).toContain("`https://github.com/acme/orchestrator` at its default branch");
  });

  const readers: readonly ReferenceReposReader[] = ["planning", "implementation", "in-loop-review", "post-push-review"];

  it("gives every reader the shared opening, then instructions of its own", () => {
    const sections = readers.map((reader) => buildReferenceReposSection([arrived], reader));
    for (const section of sections) expect(section).toContain("available in the workspace as read-only reference material");
    expect(new Set(sections).size).toBe(readers.length);
  });

  it("asks planning to confirm the issue's claims and record in the plan which the checkout confirms and which it contradicts", () => {
    const section = buildReferenceReposSection([arrived], "planning");
    expect(section).toContain("When the issue states how one of them behaves, confirm the claim against its checkout");
    expect(section).toContain("say in the plan which claims the checkout confirms and which it contradicts");
  });

  it("asks implementation to confirm the claims it was given before it edits, naming no plan, since a project may run without planning", () => {
    const section = buildReferenceReposSection([arrived], "implementation");
    expect(section).toContain("Before you edit, confirm against its checkout each claim you were given");
    expect(section).toContain("where a claim and the checkout disagree, follow the checkout");
    expect(section).not.toMatch(/\bplan\b/i);
  });

  it("asks both reviews to check the claims the change adds and those the sections it edits still make", () => {
    for (const reader of ["in-loop-review", "post-push-review"] as const) {
      expect(buildReferenceReposSection([arrived], reader)).toContain("the claims the change adds, and those the sections it edits still make");
    }
  });

  it("tells the in-loop review where a contradicted claim goes in its verdict, which has no severity levels", () => {
    const section = buildReferenceReposSection([arrived], "in-loop-review");
    expect(section).toContain("in blocking_issues when acting on it fails");
    expect(section).toContain("Note it in feedback when it only describes");
    expect(section).not.toMatch(/\b(?:minor|medium)\b/);
  });

  it("tells a post-push reviewer to rate a claim that fails when acted on blocking, never medium, so the project's reviewer selection cannot make it advisory", () => {
    const section = buildReferenceReposSection([arrived], "post-push-review");
    expect(section).toContain("rate it blocking, never medium, if acting on it fails");
    expect(section).toContain("Rate it minor if it only describes");
  });

  it("gives neither planning nor implementation a rule for reporting a contradicted claim", () => {
    for (const reader of ["planning", "implementation"] as const) {
      expect(buildReferenceReposSection([arrived], reader)).not.toMatch(/rate it|blocking_issues/i);
    }
  });

  it("names a repository that did not arrive with its cause, and asks no reader to confirm anything against it", () => {
    for (const reader of readers) {
      const section = buildReferenceReposSection([missed], reader);
      expect(section).toContain("`https://github.com/acme/private`: the repository is private");
      expect(section).toContain("Do not assert anything");
      expect(section).not.toMatch(/confirm/i);
    }
  });
});

describe("githubRepoParts", () => {
  it("reads the owner and name from a stored URL, as normalizeGitHubRepo stores it", () => {
    expect(githubRepoParts(normalizeGitHubRepo("acme/widgets", "repo"))).toEqual({ owner: "acme", repo: "widgets" });
    expect(githubRepoParts("https://github.com/acme/widgets.git")).toEqual({ owner: "acme", repo: "widgets" });
    expect(githubRepoParts("https://GitHub.com/acme/widgets/tree/main")).toEqual({ owner: "acme", repo: "widgets" });
  });

  it("is null for anything that is not a github.com owner and name", () => {
    expect(githubRepoParts("https://gitlab.com/acme/widgets")).toBeNull();
    expect(githubRepoParts("https://github.com/acme")).toBeNull();
    expect(githubRepoParts("acme/widgets")).toBeNull();
  });
});

describe("normalizeGitHubRepo", () => {
  it("expands owner/repo shorthand", () => {
    expect(normalizeGitHubRepo("acme/docs", "referenceRepos")).toBe("https://github.com/acme/docs");
  });

  it("passes through an https://github.com URL unchanged", () => {
    expect(normalizeGitHubRepo("https://github.com/acme/docs", "referenceRepos")).toBe(
      "https://github.com/acme/docs",
    );
  });

  it("trims surrounding whitespace before matching", () => {
    expect(normalizeGitHubRepo("  acme/docs  ", "referenceRepos")).toBe("https://github.com/acme/docs");
  });

  it.each([
    ["an SSH remote", "git@github.com:acme/docs.git"],
    ["a non-GitHub host", "https://gitlab.com/acme/docs"],
    ["the www subdomain", "https://www.github.com/acme/docs"],
    ["a plain http URL", "http://github.com/acme/docs"],
    ["an unparseable URL", "https://"],
    ["a bare word", "docs"],
    ["three path segments", "acme/docs/extra"],
    ["a URL embedding a token", "https://x-access-token:ghs_SECRET@github.com/acme/docs"],
    ["a URL embedding a bare username", "https://someone@github.com/acme/docs"],
  ])("rejects %s", (_label, value) => {
    expect(() => normalizeGitHubRepo(value, "referenceRepos")).toThrow(/referenceRepos/);
  });

  it("names the caller's field in the error, so one function serves two settings", () => {
    expect(() => normalizeGitHubRepo("git@github.com:a/b.git", "skillsRepo")).toThrow(/skillsRepo/);
  });

  it("distinguishes an embedded credential from a bad host", () => {
    expect(() => normalizeGitHubRepo("https://user:tok@github.com/acme/docs", "referenceRepos"))
      .toThrow(/must not carry a username or token/);
  });

  // The message reaches an admin API response and the logs behind it.
  it("does not echo the credential back in the error", () => {
    let message = "";
    try {
      normalizeGitHubRepo("https://x-access-token:ghs_SUPERSECRET@github.com/acme/docs", "referenceRepos");
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/must not carry/);
    expect(message).not.toContain("ghs_SUPERSECRET");
  });

  // Userinfo precedes the host, so an @ later in the URL is not a credential.
  it("accepts an @ in the path", () => {
    expect(normalizeGitHubRepo("https://github.com/acme/docs@v1", "referenceRepos")).toBe(
      "https://github.com/acme/docs@v1",
    );
  });
});

describe("normalizeReferenceRepos", () => {
  const entry = { repo: "acme/docs", path: "docs-source" };

  it("returns null for absent and for empty, so the column stores one unset value", () => {
    expect(normalizeReferenceRepos(null)).toBeNull();
    expect(normalizeReferenceRepos(undefined)).toBeNull();
    expect(normalizeReferenceRepos([])).toBeNull();
  });

  it("normalizes the repo and keeps the path", () => {
    expect(normalizeReferenceRepos([entry])).toEqual([
      { repo: "https://github.com/acme/docs", path: "docs-source" },
    ]);
  });

  it("omits ref entirely when absent rather than storing undefined", () => {
    const [only] = normalizeReferenceRepos([entry])!;
    expect(only).not.toHaveProperty("ref");
  });

  it("keeps and trims a ref when present", () => {
    expect(normalizeReferenceRepos([{ ...entry, ref: "  v1.1.0  " }])).toEqual([
      { repo: "https://github.com/acme/docs", path: "docs-source", ref: "v1.1.0" },
    ]);
  });

  it("accepts the same repository twice at two paths on two refs", () => {
    const entries = normalizeReferenceRepos([
      { repo: "acme/docs", path: "stable-source", ref: "v1.1.0" },
      { repo: "acme/docs", path: "latest-source", ref: "testing" },
    ]);
    expect(entries).toHaveLength(2);
    expect(entries![0].repo).toBe(entries![1].repo);
  });

  it("preserves declaration order", () => {
    const entries = normalizeReferenceRepos([
      { repo: "acme/a", path: "a" },
      { repo: "acme/b", path: "b" },
      { repo: "acme/c", path: "c" },
    ]);
    expect(entries!.map((e) => e.path)).toEqual(["a", "b", "c"]);
  });

  it.each([
    ["a non-array", { repo: "acme/docs", path: "x" }],
    ["a non-object entry", ["acme/docs"]],
    ["a null entry", [null]],
    ["an array entry", [[]]],
    ["a missing repo", [{ path: "x" }]],
    ["a blank repo", [{ repo: "   ", path: "x" }]],
    ["a missing path", [{ repo: "acme/docs" }]],
    ["a non-string path", [{ repo: "acme/docs", path: 7 }]],
    ["a blank ref", [{ repo: "acme/docs", path: "x", ref: "  " }]],
    ["a non-string ref", [{ repo: "acme/docs", path: "x", ref: 7 }]],
  ])("rejects %s", (_label, value) => {
    expect(() => normalizeReferenceRepos(value)).toThrow();
  });

  it("rejects more than ten entries", () => {
    const many = Array.from({ length: 11 }, (_, i) => ({ repo: "acme/docs", path: `p${i}` }));
    expect(() => normalizeReferenceRepos(many)).toThrow(/at most 10 entries, not 11/);
  });

  it("accepts exactly ten", () => {
    const ten = Array.from({ length: 10 }, (_, i) => ({ repo: "acme/docs", path: `p${i}` }));
    expect(normalizeReferenceRepos(ten)).toHaveLength(10);
  });

  it("rejects two entries sharing a path, comparing the normalized form", () => {
    expect(() =>
      normalizeReferenceRepos([
        { repo: "acme/a", path: "shared" },
        { repo: "acme/b", path: "./shared/" },
      ]),
    ).toThrow(/share the path/);
  });
});

describe("normalizeReferenceRepos path rules", () => {
  const withPath = (p: unknown) => () => normalizeReferenceRepos([{ repo: "acme/docs", path: p }]);

  it.each([
    ["an absolute posix path", "/etc/passwd"],
    ["a Windows drive path", "C:\\Windows"],
    ["a parent traversal", "../outside"],
    ["a traversal in the middle", "docs/../../outside"],
    ["a path that normalizes to the workspace root", "docs/.."],
    ["a bare dot", "."],
    ["an empty string", ""],
    ["whitespace only", "   "],
    ["the git directory", ".git"],
    ["a path inside the git directory", ".git/hooks"],
    ["the runner's scratch directory", "ai-output"],
    ["the planning comments directory inside it", "ai-output/comments"],
    ["a path that normalizes into it", "docs/../ai-output/comments"],
    ["a backslash separator", "vendor\\upstream"],
    ["a backslash traversal attempt", "vendor\\..\\..\\etc"],
  ])("rejects %s", (_label, value) => {
    expect(withPath(value)).toThrow();
  });

  // Backslash cannot traverse on the runner, so this is a typo guard rather than a
  // security control — the message should say so.
  it("tells the operator to use forward slashes", () => {
    expect(withPath("vendor\\upstream")).toThrow(/must use forward slashes/);
  });

  it("rejects a path over 256 characters", () => {
    expect(withPath("a".repeat(257))).toThrow(/is 257 characters/);
  });

  // A checkout there would be read as the run's own output: its Markdown posted as the run's comments, or taken for a plan.
  it("tells the operator the scratch directory is the runner's own", () => {
    expect(withPath("ai-output/comments")).toThrow(/must not be inside ai-output, which the runner keeps for its own output/);
  });

  it("allows a directory whose name only begins like the scratch directory, and one nested elsewhere", () => {
    const entries = normalizeReferenceRepos([
      { repo: "acme/docs", path: "ai-outputs" },
      { repo: "acme/lib", path: "vendor/ai-output" },
    ]);
    expect(entries!.map((e) => e.path)).toEqual(["ai-outputs", "vendor/ai-output"]);
  });

  it("allows a dot-prefixed directory that is not .git", () => {
    const entries = normalizeReferenceRepos([{ repo: "acme/docs", path: ".github-source" }]);
    expect(entries![0].path).toBe(".github-source");
  });

  it("allows a nested path and strips a trailing slash", () => {
    const entries = normalizeReferenceRepos([{ repo: "acme/docs", path: "vendor/upstream/" }]);
    expect(entries![0].path).toBe("vendor/upstream");
  });

  it("collapses a redundant segment rather than rejecting it", () => {
    const entries = normalizeReferenceRepos([{ repo: "acme/docs", path: "vendor/./upstream" }]);
    expect(entries![0].path).toBe("vendor/upstream");
  });
});
