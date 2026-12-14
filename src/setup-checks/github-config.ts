/** Checks of the GitHub App and the repositories each project's runs read: the `github` group. */

import type { RepoMapping } from "../config.js";
import { appCredentialsProblem, appCredentialsRefused, appInstallUrl, CLOCK_SKEW_TOLERANCE_S, type AppIdentityRead } from "../github-app-auth.js";
import { GITHUB_APP_EVENTS, GITHUB_APP_PERMISSIONS, permissionLevelCovers } from "../github-app-permissions.js";
import { GitHubApiError } from "../github-errors.js";
import type { RepositoryFacts, RepositoryFactsRequest } from "../github.js";
import { REPO_PROMPT_FILES_KEY } from "../orchestrator-settings.js";
import { githubRepoParts } from "../reference-repos.js";
import { resolveReviewProcess } from "../review-process.js";
import { resolveExecutionPath } from "../runner-mode.js";
import { isWorkflowSyncInProgress } from "../workflow-sync-queue.js";
import { buildSyncBranchName } from "../workflow-sync.js";
import { defineCheck, waitOnCheck, type DeclaredSetupCheckContext, type SetupCheck, type SetupCheckContext, type SetupCheckOutcome } from "./contract.js";

/** What a read of the App needs: its credentials, and GitHub's answer to them. */
type AppReads = DeclaredSetupCheckContext<"env", "app">;

/** The expression naming a workflow file on `branch`, or on GitHub's default branch when `branch` is null. */
export function workflowFileExpression(branch: string | null, file: string): string {
  return `${branch ?? "HEAD"}:.github/workflows/${file}`;
}

/** The workflow files a project's dispatches need: its implementation workflow, and its planning workflow while planning is on. */
export function workflowFiles(mapping: RepoMapping): string[] {
  return [mapping.workflowFile, ...(mapping.planningEnabled && mapping.planningWorkflowFile ? [mapping.planningWorkflowFile] : [])];
}

/** The root prompt files the creation setting `repoPromptFiles` decides whether runs read, in the order the checks list them. */
const REPO_PROMPT_FILES = ["PLANNING.md", "WORKFLOW.md"];

/** The expression naming `file` at a repository's root on `branch`. */
const promptFileExpression = (branch: string, file: string): string => `${branch}:${file}`;

/**
 * Every repository on `owner` that some project's runs read, with what the checks look up in it.
 * Repository names are lowercased, as GitHub matches them, so a repository read by two projects is asked for once.
 */
export function ownerRepositoryRequests(mappings: Record<string, RepoMapping>, owner: string): RepositoryFactsRequest[] {
  const requests = new Map<string, { expressions: Set<string>; heads: Set<string> }>();
  const ask = (repoOwner: string, repo: string, expressions: string[], heads: string[]) => {
    if (repoOwner.toLowerCase() !== owner.toLowerCase()) return;
    const request = requests.get(repo.toLowerCase()) ?? { expressions: new Set<string>(), heads: new Set<string>() };
    for (const expression of expressions) request.expressions.add(expression);
    for (const head of heads) request.heads.add(head);
    requests.set(repo.toLowerCase(), request);
  };
  for (const mapping of Object.values(mappings)) {
    const files = workflowFiles(mapping).flatMap((file) => [workflowFileExpression(null, file), workflowFileExpression(mapping.defaultBranch, file)]);
    // The bare branch tells a missing branch from a branch that lacks the files.
    // The root prompt files are read on the project's branch, as a run resolves them.
    const expressions = [mapping.defaultBranch, ...files, ...REPO_PROMPT_FILES.map((file) => promptFileExpression(mapping.defaultBranch, file))];
    ask(mapping.owner, mapping.repo, expressions, [buildSyncBranchName(mapping.branchPrefix)]);
    for (const reference of mapping.referenceRepos ?? []) {
      const parts = githubRepoParts(reference.repo);
      if (parts) ask(parts.owner, parts.repo, reference.ref ? [reference.ref] : [], []);
    }
    const skills = mapping.skillsRepo ? githubRepoParts(mapping.skillsRepo) : null;
    if (skills) ask(skills.owner, skills.repo, [], []);
  }
  return [...requests].map(([repo, { expressions, heads }]) => ({ repo, expressions: [...expressions], openPullRequestHeads: [...heads] }));
}

const unreachable = (err: unknown): SetupCheckOutcome => ({
  state: "cannot-verify",
  detail: `The orchestrator could not reach GitHub: ${err instanceof Error ? err.message : String(err)}`,
  fix: "Check that the orchestrator can reach api.github.com.",
});

/** Why GitHub cannot be asked as the App, in env.github-app's own words, or null when it can. */
function credentialsGate(ctx: Pick<SetupCheckContext, "env">): SetupCheckOutcome | null {
  if (ctx.env.GITHUB_TOKEN_SOURCE === "builddown") return null;
  const problem = appCredentialsProblem(ctx.env);
  return problem ? { state: "cannot-verify", detail: `${problem}, so GitHub cannot be asked as the App`, ...waitOnCheck("env.github-app") } : null;
}

/** GitHub's answer to the App's credentials, or the outcome that says why it could not be asked. */
async function readApp(ctx: AppReads): Promise<{ app: AppIdentityRead } | { outcome: SetupCheckOutcome }> {
  const gate = credentialsGate(ctx);
  if (gate) return { outcome: gate };
  try {
    return { app: await ctx.githubSetupFacts().app() };
  } catch (err) {
    return { outcome: unreachable(err) };
  }
}

/** How far this host's clock runs from GitHub's, in seconds, positive when the host is ahead. Null without GitHub's `Date`. */
function clockSkewSeconds(app: AppIdentityRead): number | null {
  return app.githubTime === null ? null : Math.round((app.localTime - app.githubTime) / 1000);
}

function describeSkew(seconds: number): string {
  const size = Math.abs(seconds);
  return `${size} second${size === 1 ? "" : "s"} ${seconds >= 0 ? "ahead of" : "behind"} GitHub's`;
}

const CLOCK_FIX = "Resync the host clock with NTP (on WSL, run hwclock -s).";

/** What GitHub did when it neither accepted nor refused the App's credentials, a 5xx or a rate limit, so nothing about them is known. */
const unjudged = (app: AppIdentityRead) => `GitHub answered HTTP ${app.status} rather than accepting or refusing the App's credentials`;
const RETRY_FIX = "Run the checks again once GitHub answers normally.";

type AcceptedApp = AppIdentityRead & { slug: string };

/** The App once GitHub accepts its credentials, or the outcome saying why no project can be asked about. `subject` names what the check reads. */
async function readAppFor(ctx: AppReads, subject: string): Promise<{ app: AcceptedApp } | { outcome: SetupCheckOutcome }> {
  const read = await readApp(ctx);
  if ("outcome" in read) return read;
  const { app } = read;
  if (app.slug !== null) return { app: { ...app, slug: app.slug } };
  if (!appCredentialsRefused(app)) return { outcome: { state: "cannot-verify", detail: `${unjudged(app)}, so ${subject} cannot be read`, fix: RETRY_FIX } };
  return { outcome: { state: "cannot-verify", detail: `GitHub refused the App's credentials, so ${subject} cannot be read`, ...waitOnCheck("github.app-identity") } };
}

/**
 * Judges every project once GitHub accepts the App's credentials, or says for each project why it cannot, so a fault every project
 * shares shows on each of them. `notNeeded` answers, from a project's configuration alone, why the check does not apply to it,
 * which holds whatever GitHub answers. `subject` names what the check reads, for the rows that cannot be read.
 * With no project it answers nothing, since tracker.provider already says no project is configured.
 */
async function judgeProjects(
  ctx: DeclaredSetupCheckContext<"env" | "mappings", "app">,
  subject: string,
  judge: (app: AcceptedApp | null, mapping: RepoMapping, key: string) => Promise<SetupCheckOutcome>,
  notNeeded: (mapping: RepoMapping) => SetupCheckOutcome | null = () => null,
): Promise<SetupCheckOutcome[]> {
  const projects = Object.entries(ctx.mappings());
  if (projects.length === 0) return [];
  // The App is read once per run however many projects ask (githubSetupFacts), and not at all when none needs it.
  return Promise.all(projects.map(async ([key, mapping]): Promise<SetupCheckOutcome> => {
    const off = notNeeded(mapping);
    if (off) return { ...off, project: key };
    if (ctx.env.GITHUB_TOKEN_SOURCE === "builddown") return { ...(await judge(null, mapping, key).catch(unreachable)), project: key };
    const read = await readAppFor(ctx, subject);
    if ("outcome" in read) return { ...read.outcome, project: key };
    return { ...(await judge(read.app, mapping, key).catch(unreachable)), project: key };
  }));
}

const levelLabel = (level: string) => (level === "write" ? "read and write" : "read-only");

/** Why a project's GitHub Actions checks do not apply, or null when its runs dispatch a workflow. */
function notOnGitHubActions(ctx: Pick<SetupCheckContext, "runnerMode">, { owner, repo, executionMode }: RepoMapping, needs: string): SetupCheckOutcome | null {
  const path = resolveExecutionPath(ctx.runnerMode().mode, executionMode);
  if (path === "github-actions" || path === "both") return null;
  return { state: "not-applicable", detail: `${owner}/${repo} runs on ${EXECUTION_PATH_LABEL[path] ?? path}, not GitHub Actions, so it needs no ${needs}` };
}

/** The project's own repository as the App's installation sees it, or the outcome that says why it cannot be read. */
async function projectRepository(ctx: DeclaredSetupCheckContext<never, "installation" | "repositories">, { owner, repo }: RepoMapping): Promise<{ facts: RepositoryFacts } | { outcome: SetupCheckOutcome }> {
  const github = ctx.githubSetupFacts();
  if (!(await github.installation(owner))) {
    return { outcome: { state: "cannot-verify", detail: `The App is not installed on ${owner}, so ${owner}/${repo} cannot be read`, ...waitOnCheck("github.installation") } };
  }
  let facts;
  try {
    facts = (await github.repositories(owner)).get(repo.toLowerCase());
  } catch (err) {
    if (err instanceof GitHubApiError) return { outcome: { state: "cannot-verify", detail: `GitHub refused to read ${owner}'s repositories for the App (HTTP ${err.status})`, ...waitOnCheck("github.permissions") } };
    throw err;
  }
  if (!facts?.visible) return { outcome: { state: "cannot-verify", detail: `The App's installation on ${owner} cannot see ${repo}`, ...waitOnCheck("github.installation") } };
  return { facts };
}

const fileList = (files: string[]) => files.join(" and ");

/** A time of day as an operator reads it in a detail or fix, in UTC. */
const utcTime = (epochMs: number) => `${new Date(epochMs).toISOString().slice(11, 16)} UTC`;

/** Why reads without the App were refused: GitHub's one limit on them, shared by every such read from this host. */
const rateLimitReason = (until: number) => `GitHub limited the orchestrator's reads without the App until ${utcTime(until)}`;

/**
 * Whether a repository a run reads can be cloned as the run clones it, or a problem or an unread reason when it cannot be said,
 * or, when GitHub's rate limit refused the read, until when.
 */
async function cloneable(
  ctx: DeclaredSetupCheckContext<never, "installation" | "installationRepositories" | "repositories" | "publicRepository">,
  owner: string,
  repo: string,
  ref?: string,
): Promise<{ problem?: string; unread?: string; limitedUntil?: number }> {
  const github = ctx.githubSetupFacts();
  const name = `${owner}/${repo}`;
  const installation = await github.installation(owner);
  if (!installation) {
    // A run clones it without a token, as for any repository on an owner the App is not installed on.
    const read = await github.publicRepository(owner, repo, ref);
    if (read.rateLimitedUntil !== undefined) return { limitedUntil: read.rateLimitedUntil };
    if (read.status === 404) return { problem: `${name} is private or missing, and the App is not installed on ${owner}` };
    if (read.status !== 200) return { unread: `${name} could not be read (HTTP ${read.status})` };
    return read.refExists === false ? { problem: `${name} has no ref ${ref}` } : {};
  }
  const included = await github.installationRepositories(owner);
  if (included !== null && !included.has(repo.toLowerCase())) return { problem: `${name} is outside the App's installation on ${owner}` };
  const facts = (await github.repositories(owner)).get(repo.toLowerCase());
  if (!facts?.visible) return { problem: `${name} does not exist, or the App cannot see it` };
  return ref && !facts.exists[ref] ? { problem: `${name} has no ref ${ref}` } : {};
}

/** How an operator names each place a run can execute. */
const EXECUTION_PATH_LABEL: Record<string, string> = {
  "github-actions": "GitHub Actions",
  "fly-machines": "Fly Machines",
  "local-docker": "local Docker",
  both: "GitHub Actions and Fly Machines",
};

export const GITHUB_CONFIG_CHECKS: readonly SetupCheck[] = [
  defineCheck({
    id: "github.app-identity",
    title: "GitHub App identity",
    group: "github",
    tier: "core",
    onAdminPath: false,
    perProject: false,
    verifiable: true,
    contextReaders: ["env"],
    githubReaders: ["app"],
    waitsOnChecks: ["env.github-app"],
    run: async (ctx) => {
      if (ctx.env.GITHUB_TOKEN_SOURCE === "builddown") return [{ state: "pass", detail: "managed by BuildDown" }];
      const read = await readApp(ctx);
      if ("outcome" in read) return [read.outcome];
      const { app } = read;
      if (app.slug !== null) return [{ state: "pass", detail: `GitHub accepts the credentials of the App ${app.slug}` }];
      if (!appCredentialsRefused(app)) return [{ state: "cannot-verify", detail: unjudged(app), fix: RETRY_FIX }];
      const skew = clockSkewSeconds(app);
      if (skew !== null && Math.abs(skew) > CLOCK_SKEW_TOLERANCE_S) {
        return [{ state: "fail", detail: `GitHub refused the App's credentials (HTTP ${app.status}) because the host clock is ${describeSkew(skew)}`, fix: CLOCK_FIX }];
      }
      return [{
        state: "fail",
        detail: `GitHub refused the App's ID and private key (HTTP ${app.status}), so every GitHub call fails`,
        fix: "Set GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY to the App's ID and a private key from its settings on GitHub.",
      }];
    },
  }),
  defineCheck({
    id: "github.clock",
    title: "Host clock",
    group: "github",
    tier: "core",
    onAdminPath: false,
    perProject: false,
    verifiable: true,
    contextReaders: ["env"],
    githubReaders: ["app"],
    waitsOnChecks: ["env.github-app"],
    run: async (ctx) => {
      if (ctx.env.GITHUB_TOKEN_SOURCE === "builddown") return [{ state: "pass", detail: "managed by BuildDown" }];
      const read = await readApp(ctx);
      if ("outcome" in read) return [read.outcome];
      const skew = clockSkewSeconds(read.app);
      if (skew === null) return [{ state: "cannot-verify", detail: "GitHub's response carried no Date header, so the host clock cannot be compared with it", fix: "Compare the host clock with an NTP server by hand." }];
      if (Math.abs(skew) > CLOCK_SKEW_TOLERANCE_S) {
        return [{
          state: "fail",
          detail: `The host clock is ${describeSkew(skew)}, more than the ${CLOCK_SKEW_TOLERANCE_S} seconds the App's credentials allow, so GitHub refuses them`,
          fix: CLOCK_FIX,
        }];
      }
      return [{ state: "pass", detail: `The host clock is ${describeSkew(skew)}, within the ${CLOCK_SKEW_TOLERANCE_S} seconds the App's credentials allow` }];
    },
  }),
  defineCheck({
    id: "github.installation",
    title: "GitHub App installation",
    group: "github",
    tier: "core",
    onAdminPath: false,
    perProject: true,
    verifiable: true,
    contextReaders: ["env", "mappings"],
    githubReaders: ["app", "installation", "installationRepositories"],
    waitsOnChecks: ["env.github-app", "github.app-identity"],
    run: (ctx) => judgeProjects(ctx, "the App's installations", async (app, { owner, repo }) => {
      const facts = ctx.githubSetupFacts();
      const installation = await facts.installation(owner);
      if (!installation) {
        return {
          state: "fail",
          detail: `The App is not installed on ${owner}, so the orchestrator cannot dispatch to or clone ${owner}/${repo}`,
          fix: `Install the App on ${owner}.`,
          ...(app ? { fixUrl: appInstallUrl(app.slug) } : {}),
        };
      }
      const included = await facts.installationRepositories(owner);
      if (included === null) return { state: "pass", detail: `The App is installed on ${owner} for all of its repositories` };
      if (!included.has(repo.toLowerCase())) {
        return {
          state: "fail",
          detail: `The App's installation on ${owner} does not include ${repo}, so the orchestrator cannot dispatch to or clone it`,
          fix: `Add ${repo} to the App's installation on ${owner}.`,
          ...(app ? { fixUrl: appInstallUrl(app.slug) } : {}),
        };
      }
      return { state: "pass", detail: `The App's installation on ${owner} includes ${repo}` };
    }),
  }),
  defineCheck({
    id: "github.permissions",
    title: "GitHub App permissions",
    group: "github",
    tier: "core",
    onAdminPath: false,
    perProject: true,
    verifiable: true,
    contextReaders: ["env", "mappings"],
    githubReaders: ["app", "installation"],
    waitsOnChecks: ["env.github-app", "github.app-identity", "github.installation"],
    // No fixUrl: GitHub documents the App's permissions page only as navigation, and only an owner or App manager can open it.
    run: (ctx) => judgeProjects(ctx, "the App's permissions", async (_app, { owner }) => {
      const installation = await ctx.githubSetupFacts().installation(owner);
      if (!installation) return { state: "cannot-verify", detail: `The App is not installed on ${owner}, so its permissions there cannot be read`, ...waitOnCheck("github.installation") };
      const gaps = GITHUB_APP_PERMISSIONS.filter((p) => !permissionLevelCovers(installation.permissions[p.name], p.level));
      if (gaps.length === 0) return { state: "pass", detail: `The App's installation on ${owner} has every permission the orchestrator uses` };
      // Every gap at once, so one round of grants and one approval on the installation covers them all.
      return {
        state: gaps.some((p) => p.required) ? "fail" : "warn",
        detail: `The App's installation on ${owner} lacks ${gaps.map((p) => `${p.title} (${levelLabel(p.level)})`).join(", ")}. ${gaps.map((p) => p.whenMissing).join(" ")}`,
        fix: `An organization owner or a GitHub App manager grants these in the settings of the account that owns the App: Developer settings -> GitHub Apps -> Edit -> Permissions & events. Then an owner of ${owner} approves the new permissions on its installation.`,
      };
    }),
  }),
  defineCheck({
    id: "github.target-secrets",
    title: "App secrets in GitHub Actions",
    group: "github",
    tier: "mode",
    onAdminPath: false,
    perProject: true,
    verifiable: false,
    contextReaders: ["mappings", "runnerMode"],
    run: (ctx) => {
      // With no project there is nothing to answer, as in judgeProjects.
      return Object.entries(ctx.mappings()).map(([key, mapping]): SetupCheckOutcome => {
        const { owner, repo } = mapping;
        const off = notOnGitHubActions(ctx, mapping, "App secrets");
        if (off) return { ...off, project: key };
        return {
          state: "cannot-verify",
          detail: `${owner}/${repo}'s GitHub Actions runs need the AI_IMPLEMENT_APP_ID and AI_IMPLEMENT_PRIVATE_KEY secrets, which the orchestrator has no permission to read`,
          fix: `Check both secrets in ${owner}/${repo}'s Actions secrets, or its organization's, by hand.`,
          project: key,
        };
      });
    },
  }),
  defineCheck({
    id: "github.webhook-signature",
    title: "Webhook signatures",
    group: "github",
    tier: "feature",
    onAdminPath: false,
    perProject: false,
    verifiable: true,
    contextReaders: ["env"],
    githubReaders: ["deliveries"],
    waitsOnChecks: ["env.github-app", "github.app-identity"],
    run: async (ctx) => {
      if (ctx.env.GITHUB_TOKEN_SOURCE === "builddown") return [{ state: "pass", detail: "managed by BuildDown" }];
      if (!ctx.env.GITHUB_WEBHOOK_SECRET) return [{ state: "not-applicable", detail: "GITHUB_WEBHOOK_SECRET is not set, so there is no webhook signature to check" }];
      const gate = credentialsGate(ctx);
      if (gate) return [gate];
      let listed;
      try {
        listed = await ctx.githubSetupFacts().deliveries();
      } catch (err) {
        if (err instanceof GitHubApiError) {
          return [{ state: "cannot-verify", detail: `GitHub refused to list the App's webhook deliveries (HTTP ${err.status}), so their signatures cannot be read`, ...waitOnCheck("github.app-identity") }];
        }
        return [unreachable(err)];
      }
      const partly = listed.endedEarlyWith === null ? "" : ` (GitHub ended the list early with HTTP ${listed.endedEarlyWith})`;
      const total = listed.deliveries.length;
      if (total === 0) return [{ state: "pass", detail: `The App received no webhook deliveries in the last day${partly}` }];
      const refused = listed.deliveries.filter((d) => d.status_code === 401).length;
      if (refused > 0) {
        return [{
          state: "warn",
          detail: `${refused} of the App's ${total} webhook deliveries in the last day did not match GITHUB_WEBHOOK_SECRET (HTTP 401), so the orchestrator ignored those events${partly}`,
          fix: "Set the same secret as GITHUB_WEBHOOK_SECRET and in the App's webhook settings on GitHub.",
        }];
      }
      return [{ state: "pass", detail: `None of the App's ${total} webhook deliveries in the last day failed the GITHUB_WEBHOOK_SECRET check${partly}` }];
    },
  }),
  defineCheck({
    id: "github.webhook-events",
    title: "Webhook events",
    group: "github",
    tier: "feature",
    onAdminPath: false,
    perProject: false,
    verifiable: true,
    contextReaders: ["env"],
    githubReaders: ["app"],
    waitsOnChecks: ["env.github-app", "github.app-identity"],
    // An installation whose owner has not accepted the permission an event needs shows on github.permissions, per project.
    run: async (ctx) => {
      if (ctx.env.GITHUB_TOKEN_SOURCE === "builddown") return [{ state: "pass", detail: "managed by BuildDown" }];
      // Without the secret every delivery is refused, which github.webhook-signature reports, so no event is received to judge.
      if (!ctx.env.GITHUB_WEBHOOK_SECRET) return [];
      const read = await readApp(ctx);
      if ("outcome" in read) return [read.outcome];
      const { app } = read;
      const subscribed = app.events;
      if (subscribed === null) {
        if (!appCredentialsRefused(app)) return [{ state: "cannot-verify", detail: `${unjudged(app)}, so the App's webhook events cannot be read`, fix: RETRY_FIX }];
        return [{ state: "cannot-verify", detail: "GitHub refused the App's credentials, so its webhook events cannot be read", ...waitOnCheck("github.app-identity") }];
      }
      const gaps = GITHUB_APP_EVENTS.filter((event) => !subscribed.includes(event.name));
      if (gaps.length === 0) return [{ state: "pass", detail: "The App subscribes to every webhook event the orchestrator uses" }];
      // Every gap at once, so one visit to the App's settings covers them all.
      return [{
        state: gaps.some((event) => event.required) ? "fail" : "warn",
        detail: `The App does not subscribe to ${gaps.map((event) => event.name).join(", ")}. ${gaps.map((event) => event.whenMissing).join(" ")}`,
        fix: `An organization owner or a GitHub App manager subscribes the App to these in the settings of the account that owns the App: Developer settings -> GitHub Apps -> Edit -> Permissions & events -> Subscribe to events.`,
      }];
    },
  }),
  defineCheck({
    id: "github.kg-grants",
    title: "Knowledge graph refresh access",
    group: "github",
    tier: "feature",
    onAdminPath: false,
    perProject: false,
    verifiable: true,
    contextReaders: ["env"],
    githubReaders: ["kgSourceRepo", "kgPreflight"],
    waitsOnChecks: ["env.github-app"],
    run: async (ctx) => {
      if (!ctx.env.KG_SOURCE_REPO?.trim()) return [{ state: "not-applicable", detail: "KG_SOURCE_REPO is not set, so the App needs no knowledge graph access" }];
      if (!ctx.githubSetupFacts().kgSourceRepo()) {
        return [{ state: "fail", detail: "KG_SOURCE_REPO is not an owner/repo repository name, so the knowledge graph cannot be refreshed", fix: "Set KG_SOURCE_REPO to the knowledge graph repository as owner/repo." }];
      }
      const gate = credentialsGate(ctx);
      if (gate) return [gate];
      let preflight;
      try {
        preflight = await ctx.githubSetupFacts().kgPreflight();
      } catch (err) {
        return [unreachable(err)];
      }
      if (preflight === null) return [{ state: "not-applicable", detail: "KG_SOURCE_REPO is not set, so the App needs no knowledge graph access" }];
      const failing = preflight.results.filter((r) => !r.ok);
      if (failing.length === 0) {
        const repos = new Set(preflight.results.map((r) => r.repo)).size;
        return [{ state: "pass", detail: `The App has every access the knowledge graph refresh needs, across ${repos} repositories` }];
      }
      return [{
        state: "fail",
        detail: `The App lacks access the knowledge graph refresh needs, so a refresh is refused: ${failing.map((r) => `${r.repo} ${r.grant} (HTTP ${r.status})${r.hint ? `, ${r.hint}` : ""}`).join(", ")}`,
        fix: "Give the App the access each listed repository needs on GitHub, or remove the repository from sources.yml.",
      }];
    },
  }),
  defineCheck({
    id: "github.workflow-default-branch",
    title: "Workflow files on the default branch",
    group: "github",
    tier: "mode",
    onAdminPath: false,
    perProject: true,
    verifiable: true,
    contextReaders: ["env", "mappings", "runnerMode"],
    githubReaders: ["app", "installation", "repositories", "workflowSync"],
    waitsOnChecks: ["env.github-app", "github.app-identity", "github.installation", "github.permissions"],
    run: (ctx) => judgeProjects(ctx, "the projects' workflow files", async (_app, mapping, key) => {
      const { owner, repo } = mapping;
      const read = await projectRepository(ctx, mapping);
      if ("outcome" in read) return read.outcome;
      const { facts } = read;
      const branch = facts.defaultBranch ?? "its default branch";
      const files = workflowFiles(mapping);
      const missing = files.filter((file) => !facts.exists[workflowFileExpression(null, file)]);
      const pr = facts.openPullRequests[buildSyncBranchName(mapping.branchPrefix)] ?? null;
      if (missing.length === 0) {
        if (pr) {
          return {
            state: "warn",
            detail: `${owner}/${repo} has ${fileList(files)} on ${branch}, and workflow sync pull request #${pr.number} still carries changes to them`,
            fix: `Merge pull request #${pr.number}.`,
            fixUrl: pr.url,
          };
        }
        return { state: "pass", detail: `${owner}/${repo} has ${fileList(files)} on ${branch}, where GitHub dispatches them from` };
      }
      const lead = `${owner}/${repo} lacks ${fileList(missing)} on its default branch ${branch}, so GitHub refuses to dispatch ${missing.length === 1 ? "it" : "them"}`;
      if (facts.defaultBranch !== null && mapping.defaultBranch !== facts.defaultBranch && missing.every((file) => facts.exists[workflowFileExpression(mapping.defaultBranch, file)])) {
        return {
          state: "fail",
          detail: `${lead}. They are on the project's branch ${mapping.defaultBranch}, but GitHub dispatches only workflows on the default branch`,
          fix: `Merge the workflow files from ${mapping.defaultBranch} into ${branch}, or set the project's Default Branch at /admin#projects to ${branch}.`,
        };
      }
      const sync = ctx.githubSetupFacts().workflowSync(key);
      if (sync && isWorkflowSyncInProgress(sync)) {
        return { state: "fail", detail: `${lead}. A workflow sync for this project is in progress`, fix: "Wait for the sync to open its pull request, then merge it." };
      }
      if (sync?.status === "failed" && sync.error) {
        return { state: "fail", detail: `${lead}. The last workflow sync failed: ${sync.error.message}`, fix: "Correct what the failed sync names, then click Sync workflows on the project's row at /admin#projects." };
      }
      if (pr) return { state: "fail", detail: `${lead}. Workflow sync pull request #${pr.number} carries them`, fix: `Merge pull request #${pr.number}.`, fixUrl: pr.url };
      return { state: "fail", detail: `${lead}, and no workflow sync pull request is open`, fix: "Click Sync workflows on the project's row at /admin#projects, then merge the pull request it opens." };
    }, (mapping) => notOnGitHubActions(ctx, mapping, "workflow files")),
  }),
  defineCheck({
    id: "github.workflow-mapping-branch",
    title: "Workflow files on the project's branch",
    group: "github",
    tier: "mode",
    onAdminPath: false,
    perProject: true,
    verifiable: true,
    contextReaders: ["env", "mappings", "runnerMode"],
    githubReaders: ["app", "installation", "repositories"],
    waitsOnChecks: ["env.github-app", "github.app-identity", "github.installation", "github.permissions"],
    run: (ctx) => judgeProjects(ctx, "the projects' branches", async (_app, mapping) => {
      const { owner, repo, defaultBranch: branch } = mapping;
      const read = await projectRepository(ctx, mapping);
      if ("outcome" in read) return read.outcome;
      const { facts } = read;
      if (facts.defaultBranch === null || branch === facts.defaultBranch) {
        return { state: "not-applicable", detail: `${owner}/${repo}'s project branch is its default branch, which github.workflow-default-branch checks` };
      }
      if (!facts.exists[branch]) {
        return {
          state: "fail",
          detail: `The project's branch ${branch} does not exist in ${owner}/${repo}, so its dispatches and clones fail`,
          fix: `Set the project's Default Branch at /admin#projects to a branch that exists, such as ${facts.defaultBranch}.`,
        };
      }
      const missing = workflowFiles(mapping).filter((file) => !facts.exists[workflowFileExpression(branch, file)]);
      if (missing.length === 0) return { state: "pass", detail: `${owner}/${repo}'s project branch ${branch} differs from its default branch ${facts.defaultBranch} and has the workflow files dispatches run` };
      return {
        state: "fail",
        detail: `${owner}/${repo}'s project branch ${branch} differs from its default branch ${facts.defaultBranch} and lacks ${fileList(missing)}, so dispatches to it fail`,
        fix: `Merge the workflow files into ${branch}, or set the project's Default Branch at /admin#projects to ${facts.defaultBranch}.`,
      };
    }, (mapping) => notOnGitHubActions(ctx, mapping, "workflow files")),
  }),
  defineCheck({
    id: "github.repo-prompt-files",
    title: "Repo prompt files",
    group: "github",
    tier: "feature",
    onAdminPath: false,
    perProject: true,
    verifiable: true,
    contextReaders: ["env", "mappings", "readSetting"],
    githubReaders: ["app", "installation", "repositories"],
    settingsRows: [REPO_PROMPT_FILES_KEY],
    waitsOnChecks: ["env.github-app", "github.app-identity", "github.installation", "github.permissions"],
    // Warn, never fail: a repo may keep the files on purpose, for their hooks.
    run: (ctx) => judgeProjects(ctx, "the projects' prompt files", async (_app, mapping) => {
      const { owner, repo } = mapping;
      const read = await projectRepository(ctx, mapping);
      if ("outcome" in read) return read.outcome;
      const present = REPO_PROMPT_FILES.filter((file) => read.facts.exists[promptFileExpression(mapping.defaultBranch, file)]);
      const name = `${owner}/${repo}`;
      if (present.length === 0) return { state: "pass", detail: `${name} has no PLANNING.md or WORKFLOW.md` };
      const files = fileList(present);
      // A row value other than `ignore` counts as `use`, as getRepoPromptFiles reads it.
      const ignored = ctx.readSetting(REPO_PROMPT_FILES_KEY) === "ignore";
      // WORKFLOW.md alone may be kept for its hooks, so that case is not a fault while the files are ignored.
      if (ignored && present.length === 1 && present[0] === "WORKFLOW.md") {
        return { state: "pass", detail: `${name} has WORKFLOW.md; its prompt text and model are ignored, and its hooks run` };
      }
      if (ignored) {
        return {
          state: "warn",
          detail: `${name} has ${files}; this orchestrator tells its runs to ignore their prompt text and model. The setup, verify and teardown hooks in WORKFLOW.md still run`,
          fix: "Delete PLANNING.md. Delete WORKFLOW.md too, unless it has setup, verify or teardown hooks.",
        };
      }
      return {
        state: "warn",
        detail: `${name} has ${files}; they replace the built-in prompts, and an old file can make every planning run fail`,
        fix: "Delete the files (keep WORKFLOW.md if it has hooks), or apply the creation setting repoPromptFiles=ignore from the control plane.",
      };
    }),
  }),
  defineCheck({
    id: "github.reference-repos",
    title: "Reference repositories",
    group: "github",
    tier: "feature",
    onAdminPath: false,
    perProject: true,
    verifiable: true,
    contextReaders: ["env", "mappings"],
    githubReaders: ["app", "installation", "installationRepositories", "repositories", "publicRepository"],
    waitsOnChecks: ["env.github-app", "github.app-identity"],
    run: (ctx) => judgeProjects(ctx, "the projects' reference repositories", async (_app, { owner, repo, referenceRepos }) => {
      const entries = (referenceRepos ?? []).map((entry) => ({ entry, parts: githubRepoParts(entry.repo) }));
      const results = await Promise.all(entries.map(({ entry, parts }) =>
        parts ? cloneable(ctx, parts.owner, parts.repo, entry.ref).catch((err) => ({ unread: `${entry.repo} could not be read: ${err instanceof Error ? err.message : String(err)}` }))
          : Promise.resolve({ problem: `${entry.repo} is not a GitHub repository` })));
      const problems = results.flatMap((r) => ("problem" in r && r.problem ? [r.problem] : []));
      const unread = results.flatMap((r) => ("unread" in r && r.unread ? [r.unread] : []));
      // One limit refuses every read without the App, so the refused repositories share one reason, until the latest time GitHub gave.
      const limited = results.flatMap((r, i) => ("limitedUntil" in r && r.limitedUntil !== undefined ? [{ name: `${entries[i].parts!.owner}/${entries[i].parts!.repo}`, until: r.limitedUntil }] : []));
      const limitedUntil = Math.max(...limited.map((l) => l.until));
      if (problems.length > 0) {
        return {
          state: "fail",
          detail: `Runs of ${owner}/${repo} cannot clone ${problems.length} of its ${entries.length} reference repositories: ${problems.join(", ")}`,
          fix: "Add each repository to the App's installation or make it public, and correct each ref named, under Reference Repositories at /admin#projects.",
        };
      }
      if (unread.length > 0 || limited.length > 0) {
        const reasons = [...unread, ...(limited.length > 0 ? [`${limited.map((l) => l.name).join(", ")} (${rateLimitReason(limitedUntil)})`] : [])];
        const fixes = [
          ...(limited.length > 0 ? [`Run the checks again after ${utcTime(limitedUntil)}.`] : []),
          ...(unread.length > 0 ? ["Check that the orchestrator can reach api.github.com."] : []),
        ];
        return { state: "cannot-verify", detail: `Some of ${owner}/${repo}'s reference repositories could not be read: ${reasons.join(", ")}`, fix: fixes.join(" ") };
      }
      return { state: "pass", detail: `Runs of ${owner}/${repo} can clone all ${entries.length} of its reference repositories` };
    }, ({ owner, repo, referenceRepos }) => ((referenceRepos ?? []).length === 0 ? { state: "not-applicable", detail: `${owner}/${repo} reads no reference repositories` } : null)),
  }),
  defineCheck({
    id: "github.skills-repo",
    title: "Skills repository",
    group: "github",
    tier: "feature",
    onAdminPath: false,
    perProject: true,
    verifiable: true,
    contextReaders: ["env", "mappings"],
    githubReaders: ["app", "installation", "repositories", "publicRepository"],
    waitsOnChecks: ["env.github-app", "github.app-identity"],
    run: (ctx) => judgeProjects(ctx, "the projects' skills repositories", async (_app, { owner, repo, skillsRepo }) => {
      // Judged only for a project that has one, as notNeeded below says.
      const parts = githubRepoParts(skillsRepo!);
      if (!parts) return { state: "fail", detail: `${skillsRepo} is not a GitHub repository, so no skills install`, fix: "Correct the project's Skills Repo at /admin#projects." };
      const name = `${parts.owner}/${parts.repo}`;
      if (name.toLowerCase() === `${owner}/${repo}`.toLowerCase()) return { state: "pass", detail: `${owner}/${repo}'s skills come from its own repository, which every run can clone` };
      // A run clones the skills repository with a token for the project's own repository, which reads public repositories only besides it.
      const github = ctx.githubSetupFacts();
      let visibility: "public" | "private" | "missing" | { unread: number };
      if (await github.installation(parts.owner)) {
        const facts = (await github.repositories(parts.owner)).get(parts.repo.toLowerCase());
        visibility = !facts?.visible ? "missing" : facts.private ? "private" : "public";
      } else {
        const read = await github.publicRepository(parts.owner, parts.repo);
        if (read.rateLimitedUntil !== undefined) {
          return { state: "cannot-verify", detail: `The skills repository ${name} could not be read: ${rateLimitReason(read.rateLimitedUntil)}`, fix: `Run the checks again after ${utcTime(read.rateLimitedUntil)}.` };
        }
        visibility = read.status === 200 ? "public" : read.status === 404 ? "missing" : { unread: read.status };
      }
      if (visibility === "public") return { state: "pass", detail: `The skills repository ${name} is public, so every run can clone it` };
      if (visibility === "private") {
        return {
          state: "fail",
          detail: `The skills repository ${name} is private, and runs clone it with a token for ${owner}/${repo} alone, so its skills never install`,
          fix: `Make ${name} public, or keep the skills in ${owner}/${repo}.`,
        };
      }
      if (visibility === "missing") return { state: "fail", detail: `The skills repository ${name} does not exist, or is private, so its skills never install`, fix: "Correct the project's Skills Repo at /admin#projects, or make the repository public." };
      return { state: "cannot-verify", detail: `The skills repository ${name} could not be read (HTTP ${visibility.unread})`, fix: "Check that the orchestrator can reach api.github.com." };
    }, ({ owner, repo, skillsRepo }) => (skillsRepo ? null : { state: "not-applicable", detail: `${owner}/${repo} has no skills repository` })),
  }),
  defineCheck({
    id: "github.review-process",
    title: "Review process reviewer",
    group: "github",
    tier: "feature",
    onAdminPath: false,
    perProject: true,
    verifiable: false,
    contextReaders: ["mappings"],
    // No App credential can read another App's installation on a repository, so an outside reviewer is named, never judged.
    run: (ctx) => Object.entries(ctx.mappings()).map(([key, { owner, repo, reviewProcess }]): SetupCheckOutcome => {
      const process = resolveReviewProcess(reviewProcess);
      if (process.id === "ai-implement") {
        return { project: key, state: "not-applicable", detail: `${owner}/${repo} uses the AI-Implement review, so no outside reviewer needs setting up` };
      }
      const reviewer = process.trustedAuthors.find((login) => login.endsWith("[bot]"));
      return {
        project: key,
        state: "cannot-verify",
        detail: `${owner}/${repo} uses ${process.label}, whose reviews come from ${reviewer}. The orchestrator cannot see whether that reviewer is set up on the repository.`,
        fix: `If running into issues, install that reviewer's GitHub App on ${owner}/${repo} and turn its reviews on, or choose another Review process for the project at /admin#projects.`,
      };
    }),
  }),
];
