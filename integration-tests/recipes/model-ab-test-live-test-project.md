---
target: orchestrator
auth: admin session
timeout_minutes: 60
---

# Live A/B test on the TEST project

Manual procedure proved live on 2026-12-02 on the testing orchestrator's TEST
project (`BuildDownAI/codex-sandbox-repo`), for implementation and planning.
Source: AII-2175's **Proved procedure**, copied from the results of AII-2171.

## Parameters and tools

- Stage under test: `implementation` or `planning`. Use that stage throughout
  the procedure; the planning differences below apply when it is `planning`.
- Row 1 values: `agent`, `provider`, `model`, `accountProfileId`. Row 2 is the
  orchestrator default, or the project's fallback account and fallback model.
- Orchestrator MCP, admin role: `get_project_stage_settings`, `list_projects`,
  `set_project_execution_mode`, `set_project_stage`, `get_issue_report_card`,
  `get_fleet_report`, `get_ab_test_share`, `set_ab_test_share`.
- Share: the steps and asserts below need the share 2 (50/50, its default). Read it
  with `get_ab_test_share` as part of step 1, recording both `every` and the number of
  each stage in `stages`; if `every` or the number of any stage is not 2, save 2 with
  `set_ab_test_share` and no `stage` (which sets the project number and all three
  stages) before step 5. The recorded numbers are restored at the end of the test; the
  "Share of row 2" section below proves the share itself.
- Tracker connector to file, label and cancel issues; `gh` for the pull request
  request comment and closing test pull requests.

## Steps and asserts

1. Record the TEST project settings: `get_project_stage_settings` for stages,
   agent mode and revision; `list_projects` for execution mode; `get_ab_test_share`
   for the stored share — both `every` and the number of each stage in `stages` — which
   the "Share of row 2" section restores. If `every` or the number of any stage is not
   2, save 2 with `set_ab_test_share` and no `stage`.
2. If the backend changes for the test, call `set_project_execution_mode`.
3. Set the test in one `set_project_stage` call with the stage under test, the
   four row 1 values and `abTest: true`.
4. Check the stored settings with `get_project_stage_settings`.
5. File four small issues in the test team. Each creates one new file with one
   line, and each uses a different file.
6. Add the pickup label to the four issues one at a time, in a known order.
   Wait with `get_issue_report_card` until the run of the stage under test shows
   a non-empty `abTests`, then label the next issue. Planning dispatch starts about 1 minute
   after the label; implementation dispatch about 3 minutes after it (planning
   runs first).
7. Read `get_issue_report_card` for each issue. Assert the row in label order:
   with only one stage under test, the rows alternate, first, second, first,
   second (or second, first, second, first when the counter starts odd); with
   both stages under test, any four issues labelled in a row cover the four
   planning × implementation mixes. The TEST counter is not 0 after earlier live
   tests, so assert the alternation or the set of mixes rather than a particular
   starting row. Each issue keeps the row it was given: toggling the other stage
   on or off while the test runs must not change it. Each `runs[].abTests`
   entry names the stage under test; `runs[].invocations` shows the row 1 model for row
   first and the row 2 model for row second; other stages show their normal model.
   A run's model is visible only after its first call, so read a running issue
   again after it ends.
8. Implementation only: start one more run of one issue with a request comment
   on its pull request using `gh`. Assert with `get_issue_report_card` that the
   new run has the same row and the same model. Skip this step for planning.
9. Read `get_fleet_report` with `days: 1`. Assert one entry for the test project
   with `stage` equal to the stage under test, two issues in each group, and
   `movedIssues` 0.

## Planning differences

- The row is given at the planning dispatch. The planning run has an `abTests`
  entry with `stage: "planning"`.
- Each issue's implementation run has `abTests: []` and uses its normal model.
- With planning under test, a `set_project_stage` call that also sets
  `abTest: true` on implementation is accepted; a project may have more than one
  stage under test at once.
- The `get_fleet_report` entry has `stage: "planning"`. The report compares
  implementation results by planning row: `jobs` counts the implementation jobs
  of the issues in each group; `stageJobs` counts planning jobs; token values
  are those of planning calls.
- Step 8 is not part of a planning test.

## Two stages under test at once

Planning and implementation can be under test together; each stage keeps its own
toggle and its own row from the issue's mix.

- Set `abTest: true` on both stages, each with its own row 1 values. In the
  planned run that is planning on Kimi K3.1 Pro (`moonshotai/kimi-k3.1-pro`)
  through the `openrouter-claude` OpenRouter account, and implementation on the
  DeepSeek row 1 already under test on AII and CON. Row 2 is the project default
  in both stages.
- File and label four issues as in steps 5–6. One counter per project gives each
  new issue the next mix, so any four issues labelled in a row have the four
  planning × implementation mixes, each mix once; the order depends on where the
  counter starts, because the TEST counter is not 0 after earlier live tests. An
  issue keeps its mix for both stages.
- In `get_issue_report_card`, assert that each run's `runs[].abTests` names the
  stage that ran it and that its row is that stage's row above.
  `runs[].invocations` shows the planning row 1 model on planning runs and the
  implementation row 1 model on implementation runs; a row 2 run uses the
  project default (or its fallback account). A planning run on row 2 keeps its
  planning tool list and read-only policy.
- Read `get_fleet_report` with `days: 1`. Assert two entries for the test
  project, one per stage, each with two issues per group and `movedIssues` 0.
  The planning entry's result columns are the linked implementation results,
  while `stageJobs`, stage duration and tokens come from the planning runs.
- Restore each stage with `abTest: false` as in step 10, then cancel the issues
  and close the pull requests.

## Share of row 2

This section proves the project's A/B test share, independently of the steps above.
It needs implementation under test (`abTest: true`) and the share recorded in step 1.

1. Put implementation under test with the share 2 (`set_ab_test_share` with
   `every: 2`). File and label two new issues as in steps 5–6. Each issue gets one
   row, first and second, in label order (or second and first when the counter
   starts odd); assert the two differ with `get_issue_report_card`.
2. Save the share 3 with `set_ab_test_share` and no `stage`. File and label four new
   issues. With `every: 3`, row `second` falls on turns 2, 3 and 7 of each block of 9,
   so any four turns in a row hold at least one and at most two `second`; assert at
   least one row is `second` and at least two are `first` with `get_issue_report_card`.
   No deploy is necessary: the saved share takes effect at the next new issue.
3. Start one more run of one issue from step 1 with a request comment on its pull
   request using `gh`. Assert with `get_issue_report_card` that the new run has the
   same row as the issue's first run, although the share changed since.
4. Restore the share recorded in step 1 in this order: save the project number `every`
   first with `set_ab_test_share` and no `stage` (which sets all three stages), then save
   each stage whose recorded number differs from it with `stage`. Read back with
   `get_ab_test_share` and assert `every` and each number in `stages` match what was
   recorded. Cancel the issues and close their pull requests as in step 11.

The orchestrator's MCP connector can show the tool list from before a deploy: after a
deploy, `get_ab_test_share` and `set_ab_test_share` may be missing from the connector
until it refreshes. In that case the operator saves each stage on the project's Agents
tab, where the **Save share** button of each stage calls the same tools, and restores
them the same way.

## A share for each stage

This section proves that a stage's own number is used, independently of the project
number.

1. First save the project number 10 with `set_ab_test_share` and no `stage`, then save
   implementation 2 with `set_ab_test_share` and its `stage`. Read them back with
   `get_ab_test_share` and assert `every` is 10, `stages.implementation` is 2 and
   `stages.planning` is 10.
2. Put both stages under test with `set_project_stage` and `abTest: true`. File and label
   two new issues as in steps 5–6, one after the other, with no other new TEST issue
   started between them: the project's one turn counter gives each new issue the next
   turn, so the two issues must be consecutive.
3. Read `get_issue_report_card` for each issue. At the project number 10 two issues in a
   row usually have the same implementation row, so different implementation rows show
   that the number of the stage is used; assert they differ. Assert nothing about the
   planning rows: at 10 both issues are usually `first`.
4. Restore the numbers recorded in step 1 in the order above: save the project number
   `every` first with no `stage`, then each stage whose recorded number differs from it.
   Read back `every` and `stages`. Set `abTest: false` on both stages, cancel the issues
   and close their pull requests.

## Restore and cleanup

10. Call `set_project_stage` for the stage under test with `agent`, `provider`,
    `model` and `accountProfileId` all `null`, and `abTest: false`. Call
    `set_project_execution_mode` to restore the recorded mode. Check with
    `get_project_stage_settings`. The expected end state is the values recorded
    in step 1, except that `abTest: false` stays in the stored stage: no tool
    removes the key, and the behavior is the same. Also restore the share recorded in
    step 1, so it is restored even when the section "Share of row 2" did not run: save
    the project number `every` first with `set_ab_test_share` and no `stage`, then save
    each stage whose recorded number differs from it with `stage`, and check `every` and
    `stages` with `get_ab_test_share`. This restore matches the proved TEST baseline;
    nulling overrides does not restore arbitrary overrides.
11. Close the test pull requests with `gh pr close`, and cancel the test issues
    with the pickup label removed.
