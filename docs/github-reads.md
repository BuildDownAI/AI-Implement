# GitHub reads for a project's unreleased changes

Five reads in [src/github.ts](../src/github.ts) answer the questions a release add-on asks about a project: which commits sit between two refs, which pull requests merged into a branch since a cutoff, which tags exist, what the latest Release is, and where a branch's head points. They are the data layer only; nothing in the orchestrator calls them yet, and the add-on that will is a later child.

The three list reads are paged and bounded by a **request budget** so one feature cannot spend the installation's hourly GitHub quota and starve every other orchestrator request. The two single reads are **conditional**: a caller that keeps its last `ETag` pays nothing when the answer has not changed.

Every function is exported and side-effect free, takes the token from its caller, and validates each mapped field by type before using it, as `listRepoBranchesAndTags` does. Any non-2xx response that is not a 404 or a rate-limit refusal throws `GitHubApiError` with the status, path, and body.

## The request budget

GitHub gives a GitHub App installation one hourly request budget, shared by every request made with its tokens, and a 304 answering a request that carries a token does not count against it. A paged read takes the caller's budget:

```ts
export interface GitHubReadBudget {
  /** The most pages one read requests. */
  maxPages: number;
  /** Stop before the next page when x-ratelimit-remaining falls below this share of x-ratelimit-limit (0 to 1). */
  minRemainingShare: number;
}
```

The budget is an argument, not a setting: the release add-on chooses the page cap and the floor (a quarter of the hourly budget) and keeps no stored setting for them. A read stops before it would leave the installation below that share, so the feature's read yields to the rest of the orchestrator rather than exhausting the budget first.

### How a paged read stops

`listCommitsBetween`, `listMergedPullRequests` and `listTags` share `pagedGitHubRead`. It follows the `Link` header's `rel="next"` with `parseLinkNext`, keeps the items read so far, and reports one of four stops in `PagedRead.stop`:

| While reading | `stop` | Result |
|---|---|---|
| Every page is read, or a page proves no later one can add anything | `"complete"` | All items |
| `maxPages` pages are read and a next page remains | `"page-cap"` | Items read so far |
| After a page, `x-ratelimit-remaining` is below `minRemainingShare` of `x-ratelimit-limit`, and a next page remains | `"budget"` | Items read so far |
| GitHub refuses a page for its rate limit, as `gitHubRateLimitedUntil` reads a 403 or 429 | `"rate-limited"` | Items read so far, plus `rateLimitedUntil` |
| Any other response that is not 2xx | — | Throws `GitHubApiError` |

A `maxPages` below one stops before the first request and reports `"page-cap"`: nothing established that the repository has no more results, so it is never reported as `"complete"`. The page cap is checked before the budget floor, so a read that is both at its cap and below the floor reports `"page-cap"`. Absent or unparseable rate-limit headers never trip the floor.

`PagedRead.rateLimit` is read from the **last response** — including a refusal — as `{ remaining, limit, resetAt }` with `resetAt` converted from GitHub's epoch seconds to epoch milliseconds. It is `null` when any of the three headers is absent.

### How a conditional read answers

`getLatestRelease` and `getBranchHead` share `conditionalGitHubRead`, which sends `If-None-Match` only when the caller supplies an ETag:

| GitHub answers | `ConditionalRead` |
|---|---|
| 200 | `value`, with the response's `etag` |
| 304 to the ETag sent | `notModified: true`, `value: null`, with the response's `etag` |
| 404 | `value: null`: the branch does not exist, or the repository has no Release |
| A refusal for its rate limit | `value: null`, plus `rateLimitedUntil` |
| Any other response that is not 2xx | Throws `GitHubApiError` |

A 304 to a read that sent no ETag is not an answer and throws `GitHubApiError`; that is defensive, since GitHub does not send one. `rateLimit` follows the same last-response rule as a paged read.

## The five reads

| Function | Endpoint | Result |
|---|---|---|
| `listCommitsBetween(token, owner, repo, base, head, budget)` | `GET /repos/{owner}/{repo}/compare/{base}...{head}?per_page=100` | `PagedRead<CompareCommit>` plus `totalCommits`, from `total_commits` (`null` when absent) |
| `listMergedPullRequests(token, owner, repo, baseBranch, mergedAfter, budget)` | `GET /repos/{owner}/{repo}/pulls?state=closed&base=<baseBranch>&sort=updated&direction=desc&per_page=100` | `PagedRead<MergedPullRequest>` |
| `listTags(token, owner, repo, budget)` | `GET /repos/{owner}/{repo}/tags?per_page=100` | `PagedRead<TagRef>` |
| `getLatestRelease(token, owner, repo, etag)` | `GET /repos/{owner}/{repo}/releases/latest` | `ConditionalRead<LatestRelease>` |
| `getBranchHead(token, owner, repo, branch, etag)` | `GET /repos/{owner}/{repo}/commits?sha=<branch>&per_page=1` | `ConditionalRead<string>` |

`listCommitsBetween` always sends `per_page=100`, because the compare endpoint otherwise returns at most 250 commits. It keeps GitHub's order, which is chronological, and reports `totalCommits` from the last page that carries a number. Ref segments are URL-encoded individually, so a branch name containing `/` survives.

`listMergedPullRequests` keeps each pull request whose `merged_at` is set and, when `mergedAfter` is given, strictly later than it; a closed pull request with no `merged_at` is dropped. It stops paging after a page whose **last raw** pull request was updated strictly before `mergedAfter`, because a pull request merged after that time was also updated after it, so no later page can hold a merge. `mergeCommitSha` is GitHub's `merge_commit_sha` — the merge commit, squash commit, or last rebased commit — so a caller can match it against `listCommitsBetween` whatever the project's merge style.

`listTags` maps each tag's `name` and `commit.sha`. GitHub's docs define no order for this list, so a caller that needs the newest tag reads every page.

`getLatestRelease` maps `tag_name` and `created_at` from the most recent non-prerelease, non-draft Release. A Release's `target_commitish` can be a branch name, so a caller finds the Release's commit through its tag.

`getBranchHead` takes the first commit's `sha` from the one-commit list, the same endpoint `getRefSha` reads.

## Where the request budget comes from

The caller mints a token scoped to the one repository with `contents: read` and `pull_requests: read` (`getScopedInstallationToken` in [src/github-app-auth.ts](../src/github-app-auth.ts)); listing pull requests needs the "Pull requests" read permission. The budget itself is not minted: the caller passes `maxPages` and `minRemainingShare`, and the release add-on sets the floor at a quarter of the installation's hourly budget. That policy — when to read, how long to keep an answer, which ETag to send — belongs to the add-on, not these reads.

## Tests

The five replies live in [src/__tests__/helpers/replies/github.ts](../src/__tests__/helpers/replies/github.ts) and are listed in the helpers README's Service replies section: `githubCompare`, `githubPulls`, `githubTags`, `githubLatestRelease` and `githubBranchHead`. The paged replies can set the rate-limit headers and a `Link` rel="next"; the single replies can set the rate-limit headers, an `ETag`, and a bodyless 304. [src/__tests__/github.test.ts](../src/__tests__/github.test.ts) covers every stop-table and single-read-table row over `fakeFetch`.
