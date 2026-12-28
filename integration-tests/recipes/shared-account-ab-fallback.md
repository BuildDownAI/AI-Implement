---
target: orchestrator
auth: admin session
timeout_minutes: 20
---

# Shared-account A/B fallback model (AII-2606)

Manual: requires a configured test project with implementation under A/B test, one
named account profile, and two models that profile supports. Use test issues and
restore the original stage configuration afterward.

## Steps

1. Record the project's stored implementation stage settings with
   `get_project_stage_settings`, and note the account profile used by row 1.
2. In one `set_project_stage` call, set implementation `agent`, `provider`, `model`
   and `accountProfileId` to row 1, and `fallbackAccountProfileId` to the same
   profile with a different `fallbackModel` for row 2. Set `abTest: true`. Confirm
   the save is accepted rather than refused as the same account and same model.
3. File and label issues in the test team until two runs get different rows; read
   each issue's `abTests` from `get_issue_report_card` and stop when one run is row
   `first` and the other row `second`. With the default share 2, two consecutive
   issues are enough.
4. For each dispatch, inspect the frozen `resolved_config_json` in its stored
   `run_agent_config_snapshots` row, the runner payload's `modelFallbacks`, and the
   model-auth grant's stage bindings before the run ends.
5. Let each run make its first implementation call, then read its invocation rows
   in Reports and its `[model-auth]` checkout lines in the runner log.
6. Dispatch a managed run whose first implementation call fails with
   `PROVIDER_OVERLOADED` on the shared account, and let the stage switch models.
7. Restore the recorded stage settings.

## Asserts

- Row 1's frozen `fallbackModels.implementation` is row 2's model and row 2's is
  row 1's model; both sources are `project`, and the runner payload carries the
  same map.
- Neither run's `accountFallbacks.implementation` lists the shared account: one
  account and one model fallback, not an account fallback. For a planning or review
  stage under test, no `accountFallbacks` entry carries `otherRow: true`.
- Each run's model-auth grant has exactly one implementation binding for the shared
  profile, and the runner log shows checkouts of that profile and no second account.
- After `PROVIDER_OVERLOADED`, the next call uses the other model on the same
  account, with one `[model-fallback]` line and no `[account-fallback]` line.
- Equal models on the shared account give no fallback model for either row, and a
  run whose preparation selects a later account gets no shared-account fallback
  model.
