# AII-2287 step 4 — Turn on the planning A/B test for AII and CON

> **Tracker status:** this child issue is **defined here but not yet filed**. The run that
> produced this file holds no tracker credential — the orchestrator performs every tracker
> write — so the parent AII-2287 stays open until this issue is filed in Linear and its
> completion evidence is linked there. Proposed title:
> **Turn on the planning A/B test for AII and CON (Kimi K3.1 Pro row 1)**.
> Parent: AII-2287, step 4.

This record supplies the step-4 issue body and ownership: a recorded prerequisite, a defined
scope, and its own enablement and verification work. **Filing it is the remaining action**
that satisfies the parent's breakdown rule; the parent stays open until it is filed and its
completion evidence is linked. Once filed, all status, discussion and evidence for step 4 move
to the filed issue.

## Prerequisites

- **John's explicit word.** Do not enable the planning test on AII or CON before he gives it.
  This is the gate the parent names; it is a prerequisite on this issue, not a substitute for
  an owner.
- **Step 3 proved on TEST (AII-2293).** The two-stage live run passes on TEST with Kimi
  K3.1 Pro in planning row 1 and DeepSeek in implementation row 1, and TEST is restored
  afterward.
- **Steps 1 and 2 are merged into `testing`** and the testing orchestrator has redeployed
  with them.

## Scope

- Turn on `abTest: true` on **`planning` only** for the AII and CON project mappings.
  - Row 1 is `moonshotai/kimi-k3.1-pro` through the `openrouter-claude` OpenRouter account.
  - Row 2 is each project's current planning default.
- Leave each project's **implementation** A/B test on, with its existing rows unchanged.
- Do not change review-stage configuration; AII-2295 owns that.
- Record both projects' planning stage settings before the change, so rollback restores
  the recorded values rather than nulling arbitrary overrides.

## Enablement

1. For each of AII and CON, call `get_project_stage_settings` and record the planning
   stage (agent, provider, model, account profile, fallback account/model).
2. Call `set_project_stage` for `planning` with row 1 values and `abTest: true`.
   Do not touch `implementation`.
3. Confirm the stored result with `get_project_stage_settings`.

## Verification

- `get_project_stage_settings` for AII and CON shows `abTest: true` on **both**
  `planning` and `implementation`, and the planning row 1 values above.
- File the next new issue on each project, label it, and read
  `get_issue_report_card`: the planning run records
  `abTest: { stage: "planning", row: ... }`, and that issue's implementation run records
  its own implementation row. One counter per project gives both stages the same mix.
- The first planning run on each project calls the row 1 model
  (`moonshotai/kimi-k3.1-pro`).
- `get_fleet_report` returns **two** entries for each project, one per stage under test,
  with the same outcome columns and `movedIssues` 0 for the probed issues.

## Rollback

Restore each project's planning stage to the values recorded in Enablement step 1 (not null
overrides, which restore only the proved TEST baseline) with `abTest: false`, then confirm
with `get_project_stage_settings`. Leave implementation as it was.
