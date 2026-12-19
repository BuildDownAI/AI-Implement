// fakeFetch replies shaped like GitHub's REST API (AII-1073), for the responses several test files fake
// the same way. See ../README.md.
import type { ReplyInit } from "../fake-fetch.js";

/** The contents API's answer for a file (`GET /repos/{owner}/{repo}/contents/{path}`): its text, base64-encoded. */
export function githubFile(text: string): ReplyInit {
  return { json: { type: "file", encoding: "base64", content: Buffer.from(text, "utf8").toString("base64") } };
}

/** GitHub's error body for a failed request: the message, a docs link, and the status as a string. */
export function githubError(status: number, message: string): ReplyInit {
  return { status, json: { message, documentation_url: "https://docs.github.com/rest", status: String(status) } };
}

/** The three rate-limit headers GitHub sends, as a reply's `headers`. `reset` is UTC epoch seconds, as GitHub sends it. */
export interface GitHubRateLimitReply {
  remaining: number;
  limit: number;
  reset: number;
}

function rateLimitHeaders(rateLimit?: GitHubRateLimitReply): Record<string, string> {
  if (rateLimit === undefined) return {};
  return {
    "x-ratelimit-remaining": String(rateLimit.remaining),
    "x-ratelimit-limit": String(rateLimit.limit),
    "x-ratelimit-reset": String(rateLimit.reset),
  };
}

function pageHeaders(options: { rateLimit?: GitHubRateLimitReply; next?: string }): Record<string, string> {
  return {
    ...rateLimitHeaders(options.rateLimit),
    ...(options.next === undefined ? {} : { link: `<${options.next}>; rel="next"` }),
  };
}

/** `GET /repos/{owner}/{repo}/compare/{base}...{head}`: the commits between two refs. `totalCommits: null` omits `total_commits`. */
export function githubCompare(
  commits: Array<{ sha: string; message: string; authorLogin?: string | null; committedAt: string }>,
  options: { totalCommits?: number | null; rateLimit?: GitHubRateLimitReply; next?: string } = {},
): ReplyInit {
  return {
    json: {
      ...(options.totalCommits === null ? {} : { total_commits: options.totalCommits ?? commits.length }),
      commits: commits.map((commit) => ({
        sha: commit.sha,
        commit: { message: commit.message, committer: { date: commit.committedAt } },
        author: commit.authorLogin === undefined || commit.authorLogin === null ? null : { login: commit.authorLogin },
      })),
    },
    headers: pageHeaders(options),
  };
}

/**
 * `GET /repos/{owner}/{repo}/pulls?state=closed&...`: closed pull requests.
 * `updatedAt` defaults to `mergedAt`, or to the epoch when there is no merge, so a test that reads the
 * cutoff sets it explicitly.
 */
export function githubPulls(
  pulls: Array<{
    number: number;
    title: string;
    mergeCommitSha?: string | null;
    mergedAt?: string | null;
    authorLogin?: string | null;
    labels?: string[];
    updatedAt?: string;
  }>,
  options: { rateLimit?: GitHubRateLimitReply; next?: string } = {},
): ReplyInit {
  return {
    json: pulls.map((pull) => ({
      number: pull.number,
      title: pull.title,
      // A merged pull request always has a merge commit SHA; an unmerged one has none.
      merge_commit_sha: pull.mergeCommitSha ?? (pull.mergedAt ? `merge-${pull.number}` : null),
      merged_at: pull.mergedAt ?? null,
      user: pull.authorLogin === undefined || pull.authorLogin === null ? null : { login: pull.authorLogin },
      labels: (pull.labels ?? []).map((name) => ({ name })),
      updated_at: pull.updatedAt ?? pull.mergedAt ?? "1970-01-01T00:00:00Z",
    })),
    headers: pageHeaders(options),
  };
}

/** `GET /repos/{owner}/{repo}/tags`: each tag's name and the commit it points at. */
export function githubTags(
  tags: Array<{ name: string; commitSha: string }>,
  options: { rateLimit?: GitHubRateLimitReply; next?: string } = {},
): ReplyInit {
  return {
    json: tags.map((tag) => ({ name: tag.name, commit: { sha: tag.commitSha } })),
    headers: pageHeaders(options),
  };
}

/**
 * `GET /repos/{owner}/{repo}/releases/latest`: the latest Release, or 404 when there is none.
 * Pass `status: 304` (with `etag`) for a not-modified answer; a 304 is sent bodyless.
 */
export function githubLatestRelease(
  release: { tagName: string; createdAt: string } | null,
  options: { status?: number; etag?: string; rateLimit?: GitHubRateLimitReply } = {},
): ReplyInit {
  const status = options.status ?? (release === null ? 404 : 200);
  return {
    status,
    ...(release !== null && status === 200 ? { json: { tag_name: release.tagName, created_at: release.createdAt } } : {}),
    ...(status === 404 ? { json: { message: "Not Found" } } : {}),
    headers: {
      ...rateLimitHeaders(options.rateLimit),
      ...(options.etag === undefined ? {} : { etag: options.etag }),
    },
  };
}

/**
 * `GET /repos/{owner}/{repo}/commits?sha={branch}&per_page=1`: a branch's head commit.
 * Pass `sha: null` with `status: 404`, or `status: 304` (with `etag`) for a not-modified answer, which is sent bodyless.
 */
export function githubBranchHead(
  sha: string | null,
  options: { status?: number; etag?: string; rateLimit?: GitHubRateLimitReply } = {},
): ReplyInit {
  const status = options.status ?? (sha === null ? 404 : 200);
  return {
    status,
    ...(sha !== null && status === 200 ? { json: [{ sha }] } : {}),
    ...(status === 404 ? { json: { message: "Not Found" } } : {}),
    headers: {
      ...rateLimitHeaders(options.rateLimit),
      ...(options.etag === undefined ? {} : { etag: options.etag }),
    },
  };
}
