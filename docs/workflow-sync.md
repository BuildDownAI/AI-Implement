# Workflow sync

How the orchestrator delivers its workflow templates to a target repository: what one sync writes, removes, and seeds, how a sync is triggered and recovered, and what can fail.

## What a sync writes

A sync opens (or updates) one pull request in the target repo. It touches three sets of files, all defined at the top of `src/workflow-sync.ts`:

| Set | Files | Rule |
|---|---|---|
| Always-synced | `workflows/claude-implement.yml` → `.github/workflows/<mapping.workflowFile>`, `workflows/claude-plan.yml` → `.github/workflows/<mapping.planningWorkflowFile>` (defaults `claude-implement.yml`, `claude-plan.yml`) | Overwritten on every sync when the content differs. A workflow file the mapping does not name is never written, changed, or deleted |
| `SEED_ONCE_FILES` | `workflows/WORKFLOW.md` → `WORKFLOW.md`, `workflows/PLANNING.md` → `PLANNING.md` | Written only when absent on both the base branch and the sync branch; never overwritten. Skipped entirely when the creation setting `repoPromptFiles` is `ignore` |
| `REMOVE_FILES` | `.github/workflows/comment-trigger.yml`, `.github/workflows/claude-kg-refresh.yml` | Deleted from the sync branch when present |

Templates are read from the orchestrator's package root (`templatesRoot` overrides it in tests). A missing always-synced template throws; a missing seed template is skipped.

## Prompt files and the creation setting

`WORKFLOW.md` and `PLANNING.md` are seeded only while the orchestrator's `repoPromptFiles` creation setting (the `repo_prompt_files` settings row) is `use`, its default. A sync whose options set `seedPromptFiles: false` writes neither file and lists neither in the sync pull request body; `runWorkflowSync` in `src/workflow-sync-queue.ts` sets it from `getRepoPromptFiles()`, so the setting `ignore` stops the sync re-adding the files a deleted one would otherwise come back. The setting is read in the queue rather than in `workflow-sync.ts`, so that module keeps no database import. Existing prompt files are untouched either way, and the always-synced workflows are still written. The Setup page's `github.repo-prompt-files` check reports a repository's prompt files and what to do about them.

The dispatcher calls the workflow by the mapping's `workflowFile` (implement) and `planningWorkflowFile` (planning), so the sync delivers the templates under those names (AII-738/AII-739). Two orchestrators can serve one repo during a migration, each with its own names; neither sync touches the other's files. Before any write — before even the initial repo lookup — `syncWorkflowTemplates` checks both names with the exported `isBareWorkflowFileName` and throws when a name is not a bare `.yml`/`.yaml` file name (no `/`, no `\`, no `..`). The thrown message names both the offending field (`workflowFile` or `planningWorkflowFile`) and the rule. It then checks the pair with the exported `workflowFileNamesCollide` and throws when the two names are equal, since both would resolve to the same `.github/workflows/` path.

## File name rules

A mapping's `workflowFile` and `planningWorkflowFile` must each be a bare file name ending in `.yml` or `.yaml`: no `/`, no `..`. `upsertMappingAction` rejects any other value with 400, so the admin form and the MCP `add_project` tool share the rule. The sync applies the same check before it writes, so a name stored before the rule existed fails the sync with a clear message instead of writing outside `.github/workflows/`.

## The sync branch and pull request

- Branch: `sync/ai-implement`, or `<branchPrefix>/sync/ai-implement` when the mapping sets a branch prefix (`buildSyncBranchName`).
- The branch is orchestrator-owned and disposable. `ensureSyncBranch` creates it from the base branch, or **force-resets** it to the base head on every sync, so each sync is a clean diff against base.
- Base branch: the caller's `targetBase`, else the mapping's `defaultBranch`, else the repo's GitHub default branch. A base branch that does not exist fails with a plain message naming the branch.
- One open PR per sync branch (`findSyncPr`). An existing PR is retargeted to the current base when its base differs. A changed prefix leaves the PR on the old branch open; close it by hand.
- The PR body lists the resolved paths actually synced (the mapping's `workflowFile`/`planningWorkflowFile`, not fixed defaults), the seed-once files, and the removed files.
- Result `status`: `pr-opened`, `pr-updated`, `pr-existing` (no change, PR open), or `up-to-date` (no change, no PR).

## Triggers and recovery

| Trigger | Path |
|---|---|
| Saving a mapping (`upsertMappingAction`, admin form or MCP `add_project`) | Enqueues and runs a sync in the background; the save returns 202 with `syncJobId` |
| **Sync workflows** row action, `POST /api/mappings/:teamKey/sync-workflows`, MCP `trigger_workflow_sync` | `triggerWorkflowSyncAction` enqueues and runs a sync |
| Poll loop | `processPendingWorkflowSyncs` re-runs `pending` jobs and `running` jobs idle for more than `STALE_RUNNING_MS` (5 minutes), one at a time |

`src/workflow-sync-queue.ts` keeps one row per team in `workflow_sync_queue`, so a team has at most one sync in flight. `runWorkflowSync` re-reads the mapping at run time (a deleted mapping fails the job), and leaves the job `pending` while a deploy hold is active. Clients poll `GET /api/mappings/:teamKey/sync-status/:jobId`.

## Failures

`classifySyncError` maps a failure to one of `app-not-installed`, `repo-not-found`, `permission-denied`, `clock-skew-suspected`, or `unknown`, each with an operator message. The App needs Contents, Pull requests, and **Workflows** write on the target repo; a missing Workflows permission surfaces as `permission-denied` on the `.github/workflows/` write. An invalid `workflowFile`/`planningWorkflowFile` name (see above) throws a plain `Error`, which `classifySyncError` reports as `unknown` with the message passed through verbatim.

## Distribution path

Orchestrator workflow sync is the only distribution path. Use the **Sync workflows** row action, `POST /api/mappings/:teamKey/sync-workflows`, or MCP `trigger_workflow_sync` for each mapping. There is no manual GitHub Actions bulk fallback.

## Template capability markers

Both `claude-implement.yml` and `claude-plan.yml` carry two static header lines: `# ai-implement-capability: private-run-config-v1` (private envelope transport, read by `workflow-probe.ts`) and `# ai-implement-capability: stage-agent-config-v1` (managed stage authentication, checked by the dispatch gate in `agent-run-preparation.ts`). Neither implies the other, and neither is a dispatch input. A managed run (envelope carries `agentConfig` or `credentials.modelAuthGrant`) is refused before execution on a template without the stage marker, and `postWorkflowDispatch` never strips inputs and retries for it: a 422 on a managed dispatch is returned as a failure. Runs on the legacy path keep the legacy strip-and-retry. Both templates also carry `# ai-implement-capability: stage-agent-launch-context-v1` (AII-1427): the bootstrap step validates `credentials.modelAuthContext` and exports it as masked step outputs that only the Run step maps to `AI_IMPLEMENT_MODEL_AUTH_{DISPATCH_ID,PROJECT_KEY,BACKEND,URL}`. Managed GHA readiness requires this marker as well as `stage-agent-config-v1`; a template without it is refused as `runner_incompatible` before launch, with no strip-and-retry and no Legacy downgrade. Fly and local admission are unchanged. `claude-implement.yml` alone also carries `# ai-implement-capability: github-hosted-execution-policy-v2` (AII-1437), read by `workflow-probe.ts` as `supportsExecutionPolicy`; a dispatch that carries `credentials.executionPolicy` to a workflow without it fails before launch. **Rollout order:** publish the compatible runner image, deploy the orchestrator, then sync and activate the target templates; do not resume a managed GHA smoke before the sync is verified. The retired `comment-trigger.yml` and `claude-kg-refresh.yml` stay in the sync removal list.

Both templates carry `# ai-implement-capability: openrouter-accounts-v1`, which declares that their bootstrap validators accept OpenRouter accounts. Managed GitHub Actions runs with `openrouter-api-key` in any snapshot profile or account fallback require this marker; otherwise preparation and readiness return `runner_incompatible` before dispatch. Operators must merge the workflow sync pull request before dispatching these runs. Each target repository gets the marker with its next workflow sync. Runs without OpenRouter accounts and Fly/local capability checks are unchanged.
