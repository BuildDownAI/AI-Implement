# Stage agent configuration

Stage agent configuration decides, for each stage of a run, which agent runs, through which provider, on which model, with which account's credential. A configured project uses it; a legacy project runs on the legacy path, which reads the model credential from the target repository's secrets or the orchestrator's environment.

## Stages and selections

There are three stages: `planning`, `implementation` and `review` (`STAGE_NAMES`, `src/agent-config.ts`). Each stage resolves to one selection: `agent` (`claude` or `codex`), `provider` (`anthropic`, `bedrock`, `openrouter` or `openai`), `model`, `accountProfileId` and `invocationTimeoutMs`.

## Account profiles

An account profile is a named account an operator creates on Models & providers, or through the admin API for OpenRouter. Its revisions are immutable (`model_account_profile_revisions`): each change saves a new revision. A profile has an agent, a provider, an auth mode (`anthropic-api-key`, `openai-api-key`, `openrouter-api-key`, `bedrock`, `codex-subscription`, `claude-subscription`) and a status (`active`, `disabled`, `archived`). Every active profile is usable by every project. Its credential lives encrypted on the orchestrator; a profile names it by `credentialRef`, and no read returns it. See [model-account-operations.md](model-account-operations.md).

## Defaults, overrides and the account list

A new project starts configured when the orchestrator stage defaults are on and no project configuration row already exists. Existing projects keep their mode, including projects deleted and created again. With defaults off or absent, new projects start legacy; if configuration cannot resolve, the mapping still saves in legacy mode with a warning. Environment-seeded mappings remain legacy. For configured projects, the stage defaults select the models, not the repository's model files. Until a new project's workflow sync pull request merges, dispatch starts no run for it and the ticket gets the "Managed dispatch refused" comment.

A configured project also runs when the orchestrator defaults are off, provided it sets all three stages itself: a stage is complete when it has an `agent`, `provider`, `model`, `accountProfileId` and `invocationTimeoutMs`. An incomplete stage is refused, naming the stage and its first missing field, as in `review.invocationTimeoutMs is required: the orchestrator has no stage defaults`. A project becomes configured through `set_project_agent_mode`, at creation on an orchestrator with configured defaults, or through `adopt-projects` (which needs configured defaults). The first successful opt-in without a defaults row stores a `legacy` orchestrator defaults row, so a run snapshot always names a defaults revision; that row supplies nothing and does not stop a later `adopt-env`.

The orchestrator holds the default configuration, and each project may override it field by field (`stage_agent_config_revisions`, every write a new revision). In the defaults, each stage can hold an ordered list of account entries, `accounts: [{ accountProfileId, model }]`. The first entry supplies the stage's initial account; the later entries are candidates for fallbacks. An entry's agent and provider come from its profile, and a blank model means the first entry's model. The first entry must have a nonblank model. When both flat fields and `accounts` are supplied, the first account's profile and model take precedence. A stage with a single entry is stored in the flat shape (`agent`, `provider`, `model`, `accountProfileId`), for rollback compatibility. Configuration version remains 1.

On Models & providers, the Orchestrator stage defaults card edits this list with Add account, Remove, Move up and Move down controls. Each row selects an active profile by Name and ID and supplies its model; row 1 supplies the stage model. A later model may be blank only for the same agent as row 1. Save displays server validation errors and keeps unsaved edits. A project that overrides the account profile on its Agents tab uses these defaults as fallbacks after its project account.

- Projects do not store a list. A project that overrides `accountProfileId` runs with its project account first, followed by the defaults in order without repeating that profile. Blank default models inherit the first default model, not the project model. The account order is the operator's: a subscription entry may be followed by a paid API, Bedrock or OpenRouter entry, and that order is kept. A project that overrides other fields keeps the default's fallbacks.
- `invocationTimeoutMs` is a stage field, merged field by field. A project `fallbackModel` takes precedence over the default. If a project overrides `provider` or `accountProfileId` without setting its own `fallbackModel`, the stage has no fallback model, even when the override equals the default value. Otherwise, the default `fallbackModel` is inherited, including for model-only overrides. The effective `fallbackModel` must differ from the stage model.

These inheritance rules apply while the orchestrator defaults are on. With defaults off, a configured project resolves from its own stages only: it inherits no field, no appended account and no fallback model, and the `stages`, `accounts` and `fallbackModel` of a legacy defaults row supply nothing.

The implementation, planning and review stages can also store `fallbackAccountProfileId`,
paired with `fallbackModel`. It is refused in orchestrator defaults.
A save is refused when the account is set without a project `fallbackModel`, when it
equals entry 1's effective account **and** entry 1's effective model, or when its
profile is unknown, disabled, incompatible or unsupported by the backend. `null` clears
it. When set, entry 2 is that account with the project fallback model; its agent,
provider and authentication come from the profile. The default entries follow, without
repeating an account already listed. When that account differs from entry 1's, the
fallback model belongs to it, so `fallbackModels` is empty for the stage and the model
is not used as a same-account overload fallback on entry 1. Without the field,
`fallbackModel` keeps its existing same-account behavior. Row 2 of the A/B test is
entry 2, so a fallback account makes row 2 that account and model. When planning is
the stage under test, that named entry and model are row 2 of a planning run; otherwise
the stored planning pair has no runtime effect.

Entry 2 may name entry 1's own account when its model differs from entry 1's effective
model. That entry is the other A/B row only: a row 2 run selects it, while a row 1 run
and a run with no row never select it and never list it as an account fallback, because
the same account cannot help after a usage limit, an authentication failure or a
configuration failure. Instead, each row's fallback model is the other row's model on
that account (`fallbackModels[stage]`, source `project`): entry 2's model for a row 1
run or a run with no row, entry 1's model for a row 2 run. One account and one binding
are enough; the second model is the overload fallback. A run whose preparation selects
a later account gets no such fallback model. A run that selects the shared account and
later moves during execution to an account of the same agent and provider can still use
the frozen other model after an overload; a move to a different agent or provider does
not. Equal models give no fallback model. Two different accounts keep the behavior
above unchanged.

If a later orchestrator defaults change makes entry 1 use the saved fallback account,
the entry stays usable while the two models differ, and dispatch does not throw. When
the change also makes the two models equal, dispatch skips that named entry like any
other unusable fallback and continues with later defaults; the next project save is
refused until the collision is cleared.

A project account that does not resolve is refused at save; the default accounts after it are fallbacks for a failure during a run. Saving refuses an entry that does not resolve, a profile listed twice, and an entry of another agent or provider with a blank model. Account order is the operator's choice: a paid API, Bedrock or OpenRouter entry after a subscription entry is accepted, so a run may move from subscription use to paid API use when a plan hits its limit. Errors name the stage and account index (starting at zero). The local harness uses these same rules for `stages`; its project-like `selections` block refuses lists.

The Projects Agents tab has no mode control. It shows the project mode and names the admin tool `set_project_agent_mode` for changing it. Stage overrides and their save button remain available for both modes; saves send only `stages`. Legacy runs ignore stored overrides until the project becomes configured. Unsaved projects show “Save the mapping first”.

`PUT /api/mappings/:key/agent-config` inspects readiness for a configured project, so a new configured project receives `409` when saving stage overrides until its workflow sync pull request merges.

### A/B test toggle

For the manual live procedure on TEST, see the [live A/B test recipe](../integration-tests/recipes/model-ab-test-live-test-project.md), parameterized by the stage under test.

Project settings may store an optional boolean `abTest` on `implementation`,
`planning` and `review` (`AB_TEST_STAGE_NAMES`). Absent means false. Other types (including null)
and orchestrator defaults reject this field. A project may have `abTest`
true on any of the three stages at once. Review is assigned in the same dispatch as implementation, and asked for
by implementation when review has `abTest: true`.

The project Agents tab exposes “A/B test: divide issues between row 1 and row 2 of the account list”
in each eligible stage block, and saves it with **Save agent settings**, including for
legacy projects. Each stage's checkbox is set on its own.
The admin-only `set_project_stage` tool — also reachable with the control plane's `projects` grant — can also set `abTest`.

Below the stage blocks the same tab shows the project's share as three rows, one for each stage in
the order planning, implementation and review, under the heading **A/B test share: row 2 gets one
new issue in every**. Each row has the stage name as its label, a list with the numbers 2
(`2 (50/50)`) to 10 (`10 (90/10)`), and its own **Save share** button. The tab fills the three lists
from one `get_ab_test_share` answer's `stages` object, and **Save share** writes the stage of its
button with the admin-only `set_ab_test_share` tool as `{ teamKey, every, stage }` (also reachable
with the control plane's `projects` grant). Each row has a button of its own so one click is one
tool call: **Save agent settings** checks the project's readiness and can refuse, while a share
change needs no such check, and one button for three lists could save two stages and fail on the
third. The lists and buttons stay empty and disabled until the read answers with a whole number
from 2 to 10 for every stage, and a read that fails, a refused tool, an answer with no `stages` or a
bad stage, or a late answer for a project the operator has since left leaves them that way with a
message of their own while the rest of the tab still loads and saves. All three buttons are disabled
until a save answers. A saved share applies to new issues only, with no deploy; an issue that
already has a row keeps it, and an issue gets its rows for all stages at its first run.
Managed dispatch asks ModelAbTest for the row of each stage the admission runs:

| Admission kind | Stages it asks for |
| -- | -- |
| `planning` | planning |
| `implementation` | implementation, review |
| `gap-fill` | implementation, review |
| `kg-refresh` | none |

A dispatch participates for each listed stage that has `abTest: true`, when a tracker issue is found,
no issue model override is set for that stage, and the runtime provides the
ModelAbTest ingress client. Every other dispatch gets no row and stores no A/B
record. A run whose review process makes no in-loop review call still stores its review record; the
outcome measure counts it, and it has no review usage.
Issue admission scopes supply the tracker issue id directly. PR scopes use the stored
pull request link’s tracker issue id; a pull request with no stored link is not in the test.
ModelAbTest alone assigns the row for the project and issue. A new issue gets a row for
every stage currently under test. Each stage has a number: its own `stageEvery` entry, then
the project number `every`, then 2, so a stage keeps the same share until somebody saves
one. With a stage's number 2, its row is one bit of
the issue's mix, taken at the stage's position among the stages under test in
`AB_TEST_STAGE_NAMES` order: a single stage under test reads the lowest bit and alternates
every issue, and two stages under test use two bits and the counter cycles all four mixes.
With a stage's number 3 to 10, its row is `second` when
`(mix + position - Math.floor(mix / every)) % every === every - 1`, where `position` is the
stage's place among the stages under test and `every` is that stage's number: row 2 gets one
new issue in every block of `every` turns that starts at a multiple of `every`, so 2 is
50/50 and 10 is 90/10. All stages read the same turn, so without the subtraction two
stages with different numbers can line up — with implementation at 2 and review at 10,
each row 2 review is on a row 2 build; the subtraction moves the place of row 2 by one in
each block so both cases occur. Each block still has exactly one, and the accepted effect is
that two issues that follow each other can both get row 2 at the edge of a block. A
project at 3 to 10 keeps its share after the deploy, but row 2 can go to a different new
issue than with the old formula.
The share is stored on the project's `ModelAbTest` object (absent means 2): the project
number `every` and a per-stage `stageEvery` map, saved with the admin-only
`set_ab_test_share` tool (also reachable with the control plane's `projects` grant), or
`ModelAbTest.setEvery`. A save with a `stage` changes only that stage; a save with no
`stage` sets the project number and all three stages. A saved number takes effect at the
next new issue, with no deploy. When more than one stage is under test, use 2 or 10 for
each stage: at 3 or 4 for two stages, row 1 in one stage often has row 2 in the other, so
the comparison is less clean, and with one stage at 2 and another at an odd number, row 2
stays on one row of the other stage for many issues.
The counter never resets,
so which row comes first depends on where it stands.
The assigned rows are stored per issue and stage and reused on every later call, so
toggling another stage or saving a new share does not move an issue that already has a
row. A stage enabled after the issue started gets its row at its first run and keeps it
from then on. A mix stored before rows were persisted is frozen at the fixed-bit rows the
earlier code gave it (implementation bit 0, planning bit 1, review bit 2), so deployment
changes no stored assignment, and a legacy row answers every stage. If the object does
not answer, preparation holds with `preparation_failed`; it never guesses a row. An issue
that started before the toggle was on gets its row at its next run.
Preparation receives `abTests`, one assigned row, stage and tracker issue id per stage, with
duplicate stages rejected. Issue model overrides drop only the matching stage’s record. The stage is
a value on both the request and the stored record, so the same code serves planning and
implementation. A record written before the stage became a value is read as `implementation`. Row
`first` uses ordinary resolution. Row `second` starts the stage under test at entry 2, with blank
models inherited from entry 1 before selection; entry 1 is excluded from selection, and a project
account override is not mandatory for this row. With a project fallback account, that named entry
and its fallback model are row 2. Each stage uses its own requested row; stages with no row resolve
normally. Named fallback accounts remain active for implementation, project stages with `abTest:
true`, and stages explicitly named in the row map, including row `first`. A planning run on row 2
keeps its planning tool list and read-only policy; the row changes only its account and model.

Every stage uses one fallback order: its own account (the chosen entry), then the other A/B row,
then the remaining accounts of its list. A row 1 run therefore has entries 2, 3 and later, while a
row 2 run has entry 1 first, then entry 3 and later. An entry on entry 1's own account is the other
A/B row alone, so a row 1 run leaves it out of the list and a row 2 run does not prepend entry 1
(the accounts are equal). Entry 1 is the account the operator selected as
the main one, so it stays in front of the list whatever its auth mode, as does a named fallback
account. It is copied with exactly the six `StageAccount` keys (`accountProfileId`,
`profileRevision`, `agent`, `provider`, `authMode`, `model`); entry 1 in the resolver also carries
`invocationTimeoutMs`, which the runner's strict copier refuses, so the copy omits it. An entry that
fails its check is left out, and entry 1 is dropped when it is the chosen account.
The second row is usable only when the chosen entry for the stage under test is entry 2 (stored
chosen index 1). If resolution selects any other entry, fails, chooses the same provider and model
as entry 1 (including an inherited blank model, and including entry 2 on entry 1's own account with
that same model), or its credential is not ready, or the account
requires a reservation, preparation uses ordinary resolution for that stage only and keeps the
assigned row `second` with reason `no-second-row`. This is a moved run in group `second`, never a
refusal. The same fallback applies when the chosen row-2 account fails the runner capability check
(`checkSelection`): for example an OpenRouter account on a GitHub Actions project whose synced
workflow lacks the `openrouter-accounts-v1` marker. The check runs on the fresh snapshot before it
is stored. Because the check cannot identify a stage, every still-usable row-2 stage moves to row 1
and each record gets `no-second-row`; each rejected account is removed from its own stage’s row-1
fallbacks. Other stages keep their rows. A stored snapshot is never rechecked or rewritten. A row 1
that fails the capability check remains a configuration error. Operational database failures still
fail preparation.

The frozen `accountFallbacks.planning` and `accountFallbacks.review` lists follow the same one
order: the run's own account, then the other A/B row, then the remaining accounts. With an A/B row
record for that stage, the entry of the other row carries `otherRow: true` — entry 2 on row 1,
entry 1 on row 2. It is marked only while it is in the list, its account differs from the run's,
and its model or provider differs from the run's; an entry that cannot supply a different model or
provider is not marked. An entry on the run's own account therefore never carries the mark: with
one account shared by both rows, no entry supplies an other-row mark, and the plan check and the
review check use the stage's own selection. The mark is set for planning and review, never for
implementation.
Preparation uses it when trimming bindings. The plan check and the review check use it: it tells
them that the stage's A/B test is on. It is absent when the other row's entry does not resolve or
when its credential is dropped later. An ordinary call ignores the mark.

For planning, without a planning A/B record (the test is off) the list still holds the remaining
eligible accounts in the one order, with no entry marked, so the plan check uses the stage's own
(possibly moved-to) account and model. An issue that names its planning model keeps no planning
list, and GitHub Actions carries none, where no plan check runs. The list uses the
row in use, not the record's row, so a record that says
`second` with reason `no-second-row` is treated as row 1. An ordinary planning call reads the list
when its account reaches a limit or fails to sign in, and moves to the next entry; a call that
passes `InvokeParams.otherRow: true` (kind `plan-check`, `post-push:review-check` or
`roll-up:review-check`) uses the first entry whose model differs from the stage's current model —
the overload fallback when one is active, otherwise the moved-to account's model, otherwise the
stage model — as a fixed account, so it never reviews the stage's own model. An account the stage
has already used stays eligible; with a marked entry
but no entry whose model differs, the check uses the stage's own (possibly moved-to) account
(AII-2562). The implementation list carries no mark. GitHub Actions keeps the review list, with its
mark.

The immutable `resolved_config_json` writes only the `abTests` array (no `abTest` key), and writes
neither key when no records remain. Each A/B row is stored as `{ stage, row, issueId }`, always
retaining the row from ModelAbTest, plus `reason: "no-second-row"` when ordinary resolution is used
instead. A run's rows are read from `abTests`, a list of such records, when present; records written
before that key was a list carry a single `abTest` object, which readers treat as a one-record list.
An explicit empty `abTests` list does not fall back to it. A record with no valid stage is
`implementation`, and one with an unknown row or no issue id is dropped on its own. Retries reuse
the stored records; `loadStoredAbTests` reads them
with the stage, project key and stored selection for that stage's `chosen` index
(defaulting to 0 without a stored selection). A run is moved if that index differs
from its row (0 for first, 1 for second), or a call for the stage under test differs
from its stored model or provider. The calls of the kinds `plan-check`,
`post-push:review-check` and `roll-up:review-check` are the exceptions: a check's first
attempt deliberately uses the other row when the stage carries an `otherRow` mark (and
otherwise the stage's own selection; a `review-check` call's one account-fallback retry
is likewise ordinary), so they do not move the issue, and their cost and tokens stay in
the row that planned or reviewed the issue under their own kind. Fleet comparisons exclude every
run of a moved issue from that row’s figures, and a run with more than one record
contributes once per record under its stage. Planning comparisons use linked implementation and review-fix
jobs for outcomes, while usage and stage duration come from planning runs. Without an
explicit row there is no new key. Managed dispatch omits A/B assignment for an
issue-model override on the stage under test.
Historical `preferOpenModel` metadata is discarded on read and omitted on the next save.

Before rolling back this feature, remove the `abTest` key entirely from every
stored project config that contains it. Unchecking stores false and does not
remove the key; setting null also does not remove it. Older code rejects the
unknown key during shape validation.

## Run preparation and the snapshot

When a run is prepared (`prepareAgentRun`, `src/agent-run-preparation.ts`, called inside the ImplementationRun prelaunch), `chooseStageAccount` takes each stage's first entry that passes the configuration checks (its profile resolves, and its backend is supported) and lists the later passing entries as fallbacks. When a project overrides `accountProfileId`, entry zero must pass its check or resolution fails with its reason; defaults cannot replace a failed project account. Without that override, selection can skip failed defaults. Bedrock is supported only on GitHub Actions. The chosen entries become the run's snapshot, stored once per dispatch in `run_agent_config_snapshots` and never updated; a retried preparation reuses it. Beside it, `resolved_config_json` records per stage the chosen index, each entry passed over with its reason, and the fallback list, including profile revision and auth mode. Before freezing a new dispatch, preparation checks fallback credentials using each entry's own provider, profile revision and auth mode. Unready fallbacks are dropped without refusing the run; `droppedAccountFallbacks` records profile ids and safe reason codes in `resolved_config_json`, and grants include only retained entries. Reserved subscription sessions are verified at checkout under their owner generation. The binding budget may also trim the fallback list, removing only unmarked tails so a planning or review entry marked `otherRow: true` survives with its mark and binding. Repeated preparation reuses the frozen list and grant. Primary credential failures still stop preparation. When no entry passes, the run fails with the first entry's failure.

During implementation and review, `ACCOUNT_USAGE_LIMIT`, `PROVIDER_AUTH` and `PROVIDER_CONFIG` move the run to the next unused fallback account, preserving partial work. After exhaustion, the last failure code is reported; auth/config failures retain the provider’s message. Transient provider failures keep their retry and model-fallback behavior. Planning rotates the same way: a failed study or plan call is repeated on the next account after the comment files it left are removed, and the run continues. The plan check (`otherRow`) never moves, and neither does the `review-check` reviewer call, which also passes `otherRow`; the review step repeats a failed `review-check` once without `otherRow`, on the stage's own selection, and a second failure follows the ordinary rules. Planning keeps its overload model fallback.

The primary credential is checked after the choice. A missing or unreadable primary credential fails the run as `authentication-required` and never moves the run to the next entry. Runner delivery and switching accounts during a run are separate work.

## Where to see it

`get_tenant_health` reports `stageAgents`: the orchestrator's stored `defaultsMode`
and each mapped project's `teamKey` and `agentMode` (`configured` or `legacy`).
Projects are sorted by ascending team key. Missing defaults or project rows mean
`legacy`; no mappings produces an empty project array, and unmapped project rows
are omitted. The tool reads these modes from SQLite and exposes no runner environment values.

`GET /api/mappings/:key/agent-config/resolved` shows each stage's entries in order, whether each passes the configuration checks now, and the reason when it does not. It also shows whether a project account override has no remaining default entries after it. These diagnostics check profile compatibility and support on the project's current dispatch backend(s). Preparation checks the backend of its actual request. If a stage cannot form a complete selection, its entries are empty and the route preserves the structured resolution error. The Reports page shows the profile each invocation used.

## Configured agent environment

`SAFE_CONTEXT_KEYS` in `src/model-auth-client.ts` is the source for the exact environment names a configured agent inherits:

- Runner context: `CI`, `GITHUB_ACTIONS`.
- Process context: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TERM`, `TMPDIR`, `TMP`, `TEMP`, `TZ`.
- Locale: `LANG`, `LANGUAGE`, `LC_ALL`, `LC_COLLATE`, `LC_CTYPE`, `LC_MESSAGES`, `LC_MONETARY`, `LC_NUMERIC`, `LC_TIME`, `LC_ADDRESS`, `LC_IDENTIFICATION`, `LC_MEASUREMENT`, `LC_NAME`, `LC_PAPER`, `LC_TELEPHONE`.
- Certificate locations: `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`.
- Proxies: `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY`, `http_proxy`, `https_proxy`, `no_proxy`, `all_proxy`.

Values are copied unchanged only when supplied by the runner, including empty strings. Missing or undefined values remain absent; no default `CI` or `GITHUB_ACTIONS` value is set. Other `GITHUB_*` and `ACTIONS_*` names are dropped, including `GITHUB_REPOSITORY`, `GITHUB_ENV` and `ACTIONS_RUNTIME_TOKEN`.

Protected names, forwarded secrets and the credential/routing strip lists take precedence over this allowlist. A forwarded secret named `CI` is therefore removed, as are inherited credentials such as `GITHUB_TOKEN`. After filtering, the selected account's authentication values are supplied separately for its auth mode.


The admin tool `set_project_agent_mode` changes a project's mode to `configured` or
`legacy`. It inspects nothing: no workflow readiness, account check or GitHub read.
It validates configuration resolution when moving to configured and keeps stored stages.
The orchestrator log records the cause of a `resolution-failed` answer.
A repeated request for the current mode adds no row. In-flight runs keep their stored
snapshot; the new mode applies to the next dispatch. A project with a stored row is
moved by this tool, not by `adopt-projects`.

Dispatch gates configured runs. When a configured project is not ready, dispatch starts
no run. The ticket gets "Managed dispatch refused (configuration-error): <code>. No run
was started." with the prefix "Planning failed:" or "Implementation failed:".
Repeated refusals count as dispatch failures and park the issue at the limit.
Recover by setting the project to legacy, or by merging the workflow sync pull request
and removing the park.

OpenRouter profiles use provider `openrouter` and auth mode `openrouter-api-key` with either `claude` or `codex`, on every backend. Create the profile through `POST /api/model-accounts` and store its write-only key through `PUT /api/model-accounts/:id/credential`. In orchestrator defaults, an OpenRouter entry may follow a subscription in any order the operator chooses. Both harnesses route their requests through this invocation's loopback meter (see below): Claude Code receives the meter origin as `ANTHROPIC_BASE_URL`, and Codex receives its `openrouter` provider base URL, using the selected key.

### Model settings

Every per-model tuning value is held in the `ModelSettings/<backend>` Restate
object: one map for each runner backend (`fly-machines`, `github-actions`, or
`local-docker`), from the exact model id a run sends to one entry. An agent can
read and change that map through the orchestrator's MCP, for one backend at a
time, with no admin page step. Read it with
`get_model_settings({ backend })` and save or remove one model with
`set_model_settings({ backend, model, entry })`. For example, an agent sets
Codex's reasoning effort for `gpt-6.1-sol` on GitHub Actions, then reads the map
back:

```text
set_model_settings({ "backend": "github-actions", "model": "gpt-6.1-sol", "entry": { "codexConfig": { "model_reasoning_effort": "high" } } })
get_model_settings({ "backend": "github-actions" })
```

The save's second text item reports one result per key of the entry and one
dotted result `<key>.<name>` for each nested `codexConfig` or `turnLimits` name;
a top-level key that contains a dot is refused. The read returns the map in its
first text item and the allowed keys in its second. The same two calls on
another backend change only that backend's map.

An entry's key is one tuning value. Today the allowed keys are `body`,
`contextTokens`, `env`, `turnLimits` and `codexConfig`; `get_model_settings` returns them as
`allowedKeys`, and `set_model_settings` names each saved key as applied or
unsupported. A later tuning value adds one key to the allowed-keys constant
(`MODEL_SETTING_KEYS` in `src/model-settings.ts`) and to the runner code that
applies it. The tools, the Restate object and the admin card stay as they are:
they read the map and the constant, so a new key needs neither a new tool nor a
page change.

The per-model settings are a map from the exact model id a run sends to one entry:
`{ "body": { ... }, "contextTokens": 1000000, "env": { "CLAUDE_CODE_EFFORT_LEVEL": "low" } }`. `body` holds request parameters the runner
adds to a model request, and `contextTokens` is the Claude Code context size (see
[Claude Code context size for OpenRouter](#claude-code-context-size-for-openrouter)).
The Models & providers page has a Model settings card with a runner selector, a
read-only map, and controls to save or remove one model. At launch, the run config
carries the selected backend’s map to the runner, and the runner
applies it to each call by the exact model id of that call, so a fallback or A/B model uses its
own entry. A model id with a suffix or a typing error has no entry and gets no settings, with no
warning.

`turnLimits` is a nonempty plain object for Claude Code only, saved through
`set_model_settings` like the other model settings. Its optional names are
`planning`, `implementation`, and `fix` (integers from 1 to 200), and `review`
(an integer from 5 to 200). The runner consumes these limits at run start;
review uses the review model’s `turnLimits.review`, with a built-in default of 30.
The Settings page retry policy does not configure the review limit.
See [Turn limits](#turn-limits) below.
Like `codexConfig`, save rejects non-object, empty, or invalid known values,
but preserves unknown names. Use removes unknown or invalid names individually
and removes the parent when none remain. Results include each dotted name;
the parent is applied when a valid name remains, otherwise unsupported with
`invalid_value` for invalid/empty values or `unknown_setting` for unknown names only.

`codexConfig` is a nonempty plain object of Codex config names to values.

| Codex config name | Allowed values |
| -- | -- |
| `model_reasoning_effort` | `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| `model_reasoning_summary` | `auto`, `concise`, `detailed`, `none` |

For example, `{"codexConfig":{"model_reasoning_effort":"low","model_reasoning_summary":"concise"}}`.
Codex applies these as JSON-formatted `-c name=value` arguments on every call and
sends the saved effort in `turn/start`; absent effort remains `null`. Claude ignores
this key. Unsupported effort for a particular model fails at the provider.
Saving rejects non-object, empty, or invalid known values. Unknown names are
preserved on save but removed on use, with dotted per-name results. On use,
invalid known values are removed individually; the whole key is removed if no
valid name remains. The overall key is applied when a valid name remains,
otherwise unsupported with `invalid_value` (invalid known values or empty/non-object)
or `unknown_setting` (unknown names only). Each valid name is applied; each other
name is unsupported with its corresponding reason. Defaults do not change.

Save `codexConfig` only when no project on that backend pins an older image through
`.ai-implement/image.yml` or `AI_IMPLEMENT_RUNNER_IMAGE`, and `get_deploy_posture`
shows the runner channel commit includes [AII-2405](https://linear.app/eudoxus/issue/AII-2405).
For `local-docker`, rebuild the local runner image with `npm run dev:local` first.
Orchestrator deployment and runner channel movement have no ordering guarantee
(see [Runner images](runner-images.md)); a runner without AII-2405 refuses an unknown key.

The runner adds only the `body` keys a request does not already have; a key the request sets is
left as it is. Claude Code already sends `output_config`, so a saved
`body.output_config` has no effect: the meter’s `spliceAddedKeys` only adds missing keys.
Use `env` to configure Claude Code before it builds the request.

`env` is an optional plain object of variable names to string values. Names must start
with `CLAUDE_CODE_`, must not occur in `MODEL_CREDENTIAL_KEYS` or `MODEL_SESSION_KEYS`
(`src/pipeline/process-env.ts`), and must not start with `CLAUDE_CODE_USE_`.
`CLAUDE_CODE_MAX_CONTEXT_TOKENS` and `CLAUDE_CODE_DISABLE_CLAUDE_MDS` are also refused
because the runner owns them. The selected model’s env applies on every Claude stage
and provider; runner-set values win. Codex ignores `env`. Defaults contain no env
or effort setting. Deploy both the orchestrator and runner image before saving env.
Do the same before the first save of any new key: a runner image without the change
still refuses an unknown key, and the orchestrator deploy and the runner channel
move have no order
([runner-images.md](runner-images.md)). Before the first save of a new key, check
two things: `get_deploy_posture` shows the runner channel commit includes this
change, and no project on that backend pins an older image (`.ai-implement/image.yml`
or `AI_IMPLEMENT_RUNNER_IMAGE`, [runner-images.md](runner-images.md)). The map is
shared by every project on a backend.

An unknown key in an entry is stored and ignored until a version that knows it is
deployed; a save keeps it and reports it as unsupported, and neither the launch nor
the run fails. On save, the entry being written is checked strictly, so a bad value
for a known key is still an error; the rest of the map is checked only for shape and
size. At launch and in the runner, a key this version cannot apply is dropped with a
warning naming `model:key (reason)` and never a value, so the launch and the run
continue. A structural fault or an over-size map still fails closed. Before
reverting to a version without this change, remove every unknown key from each
runner's map with `set_model_settings`; the older code refuses one at launch and
in the runner.

When the runner drops a key, the run records one `model-settings` step
(`type: "custom"`, `status: "completed"`, empty inputs, and `outputs.unapplied`
listing each dropped `{ model, key, status: "unsupported", reason }` — model id,
key name, status and reason only, never a value). Read it with `get_run_details`
and `stepId: "model-settings"`. A planning run has no step reporter and logs the
warning only.

It never logs the settings or a request body. The rules are fail-closed: a call
does not go out when a saved `body` cannot be applied.

| Entry for the model | Agent and provider | Result |
|---|---|---|
| None, or no `body`, `contextTokens`, `env`, or `codexConfig` | any | Today's behaviour, with no context size override |
| `contextTokens` | `claude`, any provider | `CLAUDE_CODE_MAX_CONTEXT_TOKENS` is the value as a string |
| `env` | `claude`, any provider | Added to the selected child environment before runner overrides |
| `env` | `codex` | Ignored |
| `codexConfig` | `codex` | `-c` arguments and `turn/start` effort |
| `codexConfig` | `claude` | Ignored |
| `contextTokens` | `codex` | Ignored; Codex takes its context size from its model catalog |
| `body` with one key or more | provider `openrouter`, either agent | The meter starts with that model's body, and adds its missing keys |
| `body` with one key or more | provider `openrouter`, meter did not start | The call does not go out (`MODEL_SETTINGS_NOT_APPLIED`) |
| `body` with one key or more | direct Anthropic or OpenAI | The same proxy adds missing keys, using the routes below |
| `body` with one key or more | `bedrock` | The call does not go out (`MODEL_SETTINGS_NOT_APPLIED`) |

A direct call uses the proxy only when its model has saved body parameters (an empty
`body` behaves like no body). Without those parameters, its route is unchanged.

| Agent | Account auth mode | Upstream origin | How the call reaches the proxy |
|---|---|---|---|
| `claude` | `anthropic-api-key` | `https://api.anthropic.com` | `ANTHROPIC_BASE_URL` = proxy origin, with loopback `NO_PROXY` and `no_proxy` entries |
| `claude` | `claude-subscription` | `https://api.anthropic.com` | The same |
| `codex` | `openai-api-key` | `https://api.openai.com` | Provider `base_url` = proxy origin + `/v1` |
| `codex` | `codex-subscription` | `https://api.openai.com` | Provider `base_url` = proxy origin + `/v1` |
| `claude` | `bedrock` | none | No call; `MODEL_SETTINGS_NOT_APPLIED`: `model settings cannot be applied: provider bedrock is not supported` |

Direct proxies have no OpenRouter sticky-routing session header. They preserve the
executor's reported cost and record no OpenRouter generations. If the proxy cannot
start, the call fails with `MODEL_SETTINGS_NOT_APPLIED` and
`model settings cannot be applied: the proxy did not start`. A selected
`OPENAI_BASE_URL` together with a direct Codex proxy is refused before spawn with
`model settings cannot be applied: a selected OPENAI_BASE_URL is not supported`.
Both Codex providers set `supports_websockets=false`, keeping requests on HTTP.

Claude Code already sends `metadata`, `thinking`, `max_tokens` and `stream`;
saved values for these keys have no effect because request keys win. The proxy
forwards sign-in tokens and API keys unchanged in headers and never logs or stores them.
Before saving body parameters for a ChatGPT plan model, complete the
[direct-provider live test](../integration-tests/recipes/model-settings-direct-providers-live-test.md)
on TEST after deploy. Remove that provider's saved body parameters if the proof fails.

The meter also refuses a request whose body cannot take the saved settings (for example a body
that is not JSON) with status 400 `invalid_request_error`; that call does not go out and the run
fails with `MODEL_SETTINGS_NOT_APPLIED`, a non-retryable `config` failure, so no account
switch follows. A refusal fails the whole invocation even if a later request succeeds.
Recovery-required errors take precedence so a possibly live child or an uncertain credential
checkpoint keeps its profile held for recovery.

The first saved setting is for `moonshotai/kimi-k3.1-pro`, which keeps its requests on the
`relace/fp4`, `wafer/us` and `fireworks/spot` providers, cheapest first, with no fallback:

```json
{
  "body": { "provider": { "only": ["relace/fp4", "wafer/us", "fireworks/spot"], "sort": "price", "allow_fallbacks": false } },
  "contextTokens": 1000000
}
```

An open model needs a provider list on each backend before a project uses it. See
[open-model-providers.md](open-model-providers.md) for the rule and the companies that are not allowed.

#### Saving the map safely

Each backend has a separate map shared by every project that launches on that
backend. The exclusive save updates only the named model: an object replaces its
entry, and `entry: null` removes it (an absent key is a no-op). Other entries are
preserved, including entries saved since the caller's last read. A first save
starts from the three built-in default entries. The saved entry is checked in save
mode; the rest of the map only for shape and size, so a version-skew key or value
never blocks a later save. An invalid saved entry leaves stored state unchanged.
Old state under `ModelSettings/orchestrator` is neither read nor copied.
See [ModelSettings](restate.md#modelsettings) for validation and error details.

Rules for each save, by a person or by an agent:

1. Choose the backend the run will use. Read its map with
   `get_model_settings({ backend })` to inspect the current entry.
2. Save only your model with `set_model_settings({ backend, model, entry })`. `entry` may also be JSON text that parses to an object or null; invalid JSON or any other parsed type is refused with 400 without saving.
   Do not send the old `settings` argument or a whole map. Saves to different
   models preserve each other; concurrent saves to the same model still replace
   that model's entry, with no revision check or history.
3. Read the backend's map back after the save and compare. To remove a test
   entry, use `set_model_settings({ backend, model, entry: null })`.
4. Do not save a test parameter for a model id that a real project uses on
   that backend. Use a model id that only the test project uses. If no such
   model id exists, the operator decides first, and the test runs only while
   no other project can dispatch on that backend. Backend isolation does not
   isolate projects sharing that backend (the cross-project fault in AII-2317).
5. A run takes its backend's map when it is dispatched. To state that a change
   touched no run, list the runs dispatched on that backend while the entry
   was saved. The list of jobs in flight before and after is not sufficient.

Known limit: a body parameter for a model that runs on a ChatGPT plan account
makes the call fail (TEST-57, 2026-12-12: `CODEX_RECOVERY_REQUIRED`; the same
model and account with no saved parameter passed). The cause is not known. No
model on such an account needs a body parameter today, so the repeat of that
test is not planned. Save no body parameter for such a model. When one is
needed, run the live test recipe first, with a model id that no real project
uses; the planning failure text then names the cause (`settings.<value>`,
AII-2379). The Claude subscription path with a saved body parameter has the
same status: no live proof on an orchestrator.

### OpenRouter metering and cost

Each stage executor invocation that selects a stage with provider `openrouter` starts one
loopback meter (`startOpenRouterMeter` in `src/pipeline/openrouter-meter.ts`), for
Codex and Claude alike, and closes it in a `finally`, so every internal retry of
that invoke shares one meter and a later invoke gets its own. For Codex the
executor points all three `base_url` places at the meter's
`http://127.0.0.1:<port>/api/v1`: the `codex exec` `-c` pairs, the app-server
`-c` pairs, and the app-server's generated `config.toml`. `env_key`, `wire_api`,
the `x-session-id` header and the model catalog are unchanged, and other
providers keep today's arguments exactly. For Claude Code the executor sets
`ANTHROPIC_BASE_URL` to the meter's origin without the trailing `/v1`
(`http://127.0.0.1:<port>/api`); Claude Code appends its own `/v1/messages`, so
each call reaches the same OpenRouter path as the fixed endpoint, and
`call.openrouterBaseUrl` is set but unused by `ClaudeCliExecutor`.

The meter also removes the `is_error` field from the tool results of each Claude Code
`/messages` request it sends to OpenRouter. Some providers behind OpenRouter, Mistral first,
refuse a request that holds the field; the result text still says the call failed, so the
model loses nothing. Only that field in direct tool-result blocks is removed, and the body is
re-serialized only when a field was removed. See
[OpenRouter usage meter](pipeline-architecture.md#openrouter-usage-meter).

Because `HTTP(S)_PROXY` reaches the model child, the executor adds `127.0.0.1`
to the child's `NO_PROXY` and `no_proxy` while a meter is active, so meter
loopback traffic never goes to the proxy. Existing entries are kept. The meter’s
outbound agent honors the runner’s `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY`
settings (including lowercase variants) through Node 24’s built-in proxy support.
SSE observation bounds the pending event and undelimited tail to 16 MiB; on
overflow it releases its copy and stops observing that reply, leaving cost
unavailable and forwarding unchanged.

Cost rule: when the meter saw at least one call and every call reported a
non-null cost, the invocation's `RunTelemetry.costUsd` is the exact decimal sum
of those calls (converted to a number only at that boundary), and the cost
status is `reported`. A request OpenRouter answered with status 400 or more
leaves the meter's `calls()` list, so a refused call no longer hides the cost of
the good calls: their sum is reported and only their generation ids are sent. A
failure inside a reply that began with `200` (an error event or an error object)
still belongs to a call in `calls()`; it makes the invocation's cost `null` /
`unavailable` only when OpenRouter reported no cost for that call. A reported
cost stays, because OpenRouter charged it. Zero calls, or any remaining call
without a cost, gives `null` / `unavailable`, never `0`. The metered cost
replaces any cost the harness's own events carried for an OpenRouter invocation,
so a Claude Code run stores the OpenRouter cost rather than Claude Code's own
session cost. A call without a generation id contributes no id, but the
invocation still reports the ids it did see.

For an OpenRouter call the stage executor starts the meter with
`routerMetadata: true`, so each forwarded request without its own
`x-openrouter-metadata` header carries `x-openrouter-metadata: enabled`; a
caller's header is kept. This makes OpenRouter name the provider of each try,
which the meter aggregates with `providerUse()` into one `ProviderUseRow` per
different provider, status, error and recovered value. With `callDetails` on,
a non-empty list is stored in the invocation record as `details.providerUse`;
an empty list omits the key, and the direct Anthropic/OpenAI proxy (started
without `routerMetadata`) never reports rows. The reading rules — which reply
event carries the metadata, how each try's status and error are derived, the
redaction/limits, and the exclusion of a request the agent program closed before
the reply's last event — are in
[pipeline-architecture.md](pipeline-architecture.md#openrouter-usage-meter).

Meter metadata rules that do not depend on the API form: a call's generation id
comes from the reply body under the existing rules, else from a valid
`x-generation-id` response header, and a body id wins. Cost comes from a
terminal Responses event (`response.completed`, `response.incomplete` or
`response.done`) when present; otherwise the last stream event whose root
carries `usage.cost` (no `response` envelope) decides, as Messages API streams
do. A terminal Responses cost wins over a root cost, so Responses behavior is
unchanged.

If the meter cannot start, the executor logs one fixed warning, points Codex at
`https://openrouter.ai/api/v1` (and leaves Claude's fixed endpoint in place),
and reports cost `unavailable`. A metering fault never stops a run **except for
a model with a saved `body` entry**: that body has nowhere else to go, so the
call does not go out and the invoke fails with `MODEL_SETTINGS_NOT_APPLIED`
(see [Model settings](#model-settings)). The meter closes after success, error,
timeout and cancel; a child that outlives the meter fails to connect rather
than blocking the runner.

### Claude Code context size for OpenRouter

Claude Code assumes a context window of **200,000 tokens** for a model it does
not know. OpenRouter serves models with larger windows, so a large issue makes
Claude Code shorten its history sooner than it needs to. The size comes from
`contextTokens` in the model settings for the exact model id of the call; the
Claude branch of `createStageExecutor` (`src/pipeline/stage-executor.ts`) sets
`CLAUDE_CODE_MAX_CONTEXT_TOKENS` in the child environment to that value. The
override follows the model id on **any** provider, not only `openrouter`. A
model with no entry keeps Claude Code's own assumption, and Codex ignores the
value because it takes its context size from its model catalog.

Local runs, the dev harness and older envelopes that omit `modelSettings` use the
default map below. The run config carries the selected runner’s map. A runner
with no save uses the default map. The first save starts from that default map,
so the three default entries stay until an operator removes them one at a time.

The default map holds the three models the runner has always sized:

| Model | `contextTokens` |
|---|---|
| `deepseek/deepseek-v4.1-flash-1017` | `1000000` |
| `moonshotai/kimi-k3.1-pro` | `1000000` |
| `z-ai/glm-5.4` | `1000000` |

To add a model, add one entry on the Models & providers page keyed by the exact
model id the run sends, with the size the model's publisher lists. A save changes
one model and keeps all other entries, including the three default entries unless
an operator removes them. The value is set independently of the meter, so a failed meter start
(the run then reaches OpenRouter directly) still gets the larger window. The
model name itself is never changed — no `[1m]` suffix — because the name is the
key for attribution, prices and the A/B test. Only the context size is
overridden; the effort level, auto-compact window, output limit and time limit
are unchanged.

The inherited-environment allowlist in `buildModelInvocationEnv`
(`src/model-auth-client.ts`) does not carry `CLAUDE_CODE_MAX_CONTEXT_TOKENS`, so
exporting it in the runner would not reach the model child; the executor sets it
on the selected child environment instead.

Proven on 2026-12-08 with Claude Code **2.1.293** (the version pinned by
`Dockerfile.session`) in the runner image, as user `coder`, with no network,
against a loopback server that records each request:

| Environment | `contextWindow` in the result event | Request |
|---|---|---|
| As before | 200000 | `effort` `high`, adaptive thinking, `max_tokens` 32000 |
| `CLAUDE_CODE_MAX_CONTEXT_TOKENS=1000000` | 1000000 | The same |

To add a model to the saved settings, add one `contextTokens` entry keyed by the
exact model id the run sends, with the size the model's publisher lists. Repeat
the loopback check against the pinned Claude Code version to confirm the value
appears in the result event, and never set a value above the model's real size:
OpenRouter refuses a request that exceeds it. OpenRouter's model list
(`https://openrouter.ai/api/v1/models`, read 2026-12-10) gives a context length
of 1,048,576 tokens for `deepseek/deepseek-v4.1-flash-1017`,
`moonshotai/kimi-k3.1-pro` and `z-ai/glm-5.4`; the default map uses the round
`1000000` for each. The loopback result event reports the value the child environment set,
not the model's own size, so the single proof of `1000000` above covers every
model mapped to that value. The rounded `1000000` stays below each model's
listed 1,048,576, so OpenRouter never receives a request above the real window.

### Claude Code review calls skip `CLAUDE.md`

Claude Code loads the repository's `CLAUDE.md` into every request, along with the
managed and user memory files. On this repository that file is about 49 KB, roughly
18.6K input tokens — 45% of a small review's first request. A review needs the diff and
its instructions, not the project guide, so the Claude branch of `createStageExecutor`
(`src/pipeline/stage-executor.ts`) sets `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` in the child
environment when the validated `agentStage` is `review`. That variable makes the
managed, user and project memory loaders return an empty list on the pinned Claude Code
**2.1.293** (`Dockerfile.session`).

It is set per invocation, for every provider of the Claude agent (`anthropic`,
`bedrock`, `openrouter`), and independently of the meter: an OpenRouter review keeps its
meter origin, loopback proxy bypass and `CLAUDE_CODE_MAX_CONTEXT_TOKENS` override as
well. A planning or implementation call — including one after a review on the same
cached executor — does not get it and still loads `CLAUDE.md`. The `claude` command's
arguments are unchanged; `--bare` is not used, because it changes the sign-in rules and
sets `CLAUDE_CODE_SIMPLE`. Codex reads `AGENTS.md` rather than `CLAUDE.md`, so no Codex
environment changes.

Proven on 2026-12-11 with the pinned 2.1.293 CLI, prompt caching disabled, and two
otherwise identical sessions in a directory holding this repository's `CLAUDE.md`:

| Environment | Provider-reported input tokens | First request body |
|---|---|---|
| As before | 41159 | 112892 bytes, contains `CLAUDE.md` |
| `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` | 22552 | 63878 bytes, no `CLAUDE.md` |

The operator accepted the resulting loss of the review rules in `CLAUDE.md` (AII-2358):
a count of stored review findings found none that depended on a rule only in that file.

### Codex sticky routing for OpenRouter

A prompt cache lives at one provider, so OpenRouter's
[sticky routing](https://openrouter.ai/docs/guides/features/prompt-caching.md)
keeps one run's calls on one provider. Its key is `session_id` in the request
body or the `x-session-id` header; when neither is set, OpenRouter falls back to
`prompt_cache_key`.

What Codex 0.159.2 sends, proven 2026-11-29 against a synthetic loopback
Responses provider with `openrouterProviderArgs()`-shaped arguments. The
provider answered the first request for each session with one harmless tool call,
so one session made two requests; the test captured the request body and headers:

- Within one `codex exec` session, both requests carried the same
  `prompt_cache_key`. The value equalled the `thread.started` thread id and the
  `session-id` and `thread-id` headers. No request carried `x-session-id`.
- An `exec resume` of that thread carried the same `prompt_cache_key` again.
- A second fresh `codex exec`, in a separate `CODEX_HOME`, carried a **different**
  `prompt_cache_key` (a new thread id): each fresh exec starts a new Codex
  session, even though both invocations belong to one run.

One observed run on 2026-11-29:

```text
firstInvocation:  ["01a229a5-4568-7f01-8e93-3499949618b2", "01a229a5-4568-7f01-8e93-3499949618b2"]
resume:           ["01a229a5-4568-7f01-8e93-3499949618b2"]
secondInvocation: ["01a229a5-4a19-7f10-90bb-fef507189e82", "01a229a5-4a19-7f10-90bb-fef507189e82"]
```

The `session-id` and `thread-id` headers matched `prompt_cache_key` on every
request; `x-session-id` was absent. Values are Codex thread ids, so they differ
on every run; the comparison is the point, not the specific ids.

So `prompt_cache_key` is stable within one Codex invocation but not across the
fresh invocations of one run, and the pinned CLI does not emit the header
OpenRouter consults first. The executor therefore sets
`model_providers.openrouter.http_headers.x-session-id` to one non-secret UUID per
runner process. `prepareConfiguredRun` generates it once for that process, and
every stage executor it builds passes it to its Codex executors. A dispatched
planning run and the implementation run of the same issue have different
`x-session-id` values; implementation and review share one value because they
run in the same process. Only the local full-loop (`src/local/full-loop.ts`),
which reuses one configured run in one process, shares a value across planning,
implementation and review. A stage executor built
without one (a direct unit-test construction) generates its own. It is sent as a
`-c` pair on `codex exec` and as a
provider-table entry in the app-server's generated TOML. Nothing else changes:
OpenAI and ChatGPT plan providers get no header, and `provider.order` is never
set, because a manual provider order turns sticky routing off. There is no new
setting or environment variable.

Harnesses that send no `x-session-id` get the same routing through the shared
OpenRouter usage meter. The stage executor passes the run's id to the meter, and
the meter adds `x-session-id` to each forwarded call that lacks one. A request
that already carries the header is forwarded with its own value, so Codex
behavior is unchanged. The meter ignores an invalid id (empty, longer than 256
characters, or outside the non-space printable ASCII range `\x21`-`\x7e`)
rather than forwarding a header value that would fail every call.

Re-run the proof with:

```bash
CODEX_PINNED_PROOF=required npx vitest run src/__tests__/codex-executor.test.ts \
  -t "prompt_cache_key is stable within one session but differs between fresh invocations"
```

The proof test `pinned proof of Codex's OpenRouter cache key` records the actual
`prompt_cache_key` arrays in its console output. It does not establish
OpenRouter's own use of that field, which is documentation only. The separate
test `pinned acceptance of the OpenRouter session header` re-runs the generated
arguments on the pinned CLI and asserts that the loopback provider receives
`x-session-id` on both the exec and app-server (`--strict-config`) paths.

### Codex model catalog for OpenRouter

`session/codex-model-catalog.json` supplies metadata for
`deepseek/deepseek-v4.1-flash-1017`, using the exact model name sent to OpenRouter.
Matching OpenRouter runs receive `model_catalog_json` on both transports: the
implementation stage through `codex exec`'s `-c model_catalog_json="..."`, and
planning/review through the app-server argument. The app-server does not receive
the source catalog directly. It receives a read-only copy written beside the
generated `config.toml` in the trusted per-invoke view, with
`apply_patch_tool_type` set to `null` in every entry. That keeps the read-only
planning/review tool list unchanged while still supplying the model's reasoning
metadata. The copy is removed with the view. OpenAI, ChatGPT plan, and unmatched
models retain their existing arguments. The catalog replaces Codex's built-in
list, so it must never be attached globally.

The executor checks `/opt/ai-implement/codex-model-catalog.json` first, then
`session/codex-model-catalog.json` relative to the installed module's package root
(in both source and compiled layouts), independently of the target workspace.
`Dockerfile.session` copies `session/` to `/opt/ai-implement/`, covering GitHub
Actions, Fly, and local Docker. A missing catalog is optional: the run continues
without the catalog argument and without a log line. A catalog that exists but
is not valid JSON, or has no `models` array, is also optional, but the executor
prints one `console.warn` naming the path and the fault without printing file
content. No setting or environment variable is needed; credentials remain in the
existing provider environment.

To add a model, start with a complete entry from the pinned binary's
`codex debug models --bundled`, then change only metadata published by the model
vendor and set `slug` to the exact OpenRouter name. This entry started from
0.159.2's first bundled entry (`gpt-6-astra`); vendor values come from
[DeepSeek's Codex integration](https://api-docs.deepseek.com/quick_start/agent_integrations/codex.md),
retrieved 2026-11-29. The current publication calls its Flash entry
`deepseek-flash`; this catalog maps that metadata to the requested OpenRouter
slug. Fields absent from DeepSeek's publication retain their bundled values.
The published `minimal_client_version` is ignored by 0.159.2. Keep
`use_responses_lite: false` and `tool_mode: null`.

`base_instructions` is the fallback instruction text that the pinned Codex
0.159.2 sends for this model when no catalog is attached. It was copied from
the `instructions` field of a recorded no-catalog request to the loopback
Responses provider, not written for this file. An empty `base_instructions`
string is accepted by the parser but removes the instructions from the request,
so never use it as a placeholder. The pinned parser also rejects omission of
both `base_instructions` and `model_messages.instructions_template`; this entry
sets `base_instructions` and omits the vendor's instruction template.
Do not remove required fields based on a newer schema. Re-run the loopback proof
after editing the catalog or upgrading Codex:

```bash
CODEX_PINNED_PROOF=required npx vitest run src/__tests__/codex-executor.test.ts
```

The 2026-11-30 proof records two real Codex 0.159.2 requests to a synthetic
loopback Responses provider, one with no catalog and one with the catalog, using
generated executor arguments (only the provider URL was redirected and the
temporary non-repository check disabled). Recorded request fields with the
catalog included:

```json
{
  "model": "deepseek/deepseek-v4.1-flash-1017",
  "reasoning": { "effort": "high" },
  "text": { "verbosity": "low" },
  "tools": [
    { "type": "custom", "name": "apply_patch" },
    { "type": "function", "name": "exec_command" }
  ]
}
```

This excerpt omits other tools and request fields. The proof asserts that the
catalog and no-catalog requests have the same nonempty `instructions` field,
that the catalog request's tool names are the control names plus
`custom:apply_patch`, and that both requests carry the same multi-agent setup
and developer instructions. `default_reasoning_level` supplies high effort and
`apply_patch_tool_type: "freeform"` supplies the grammar-backed `apply_patch`
tool. The entry sets `multi_agent_version: "v1"` and
`supports_search_tool: false`; without those values the catalog would switch to
the v2 `collaboration` namespace and add `tool_search`, which the no-catalog
request does not have. `text.verbosity: "low"` is kept because DeepSeek's
published catalog sets `support_verbosity: true` and `default_verbosity: "low"`.
Despite `shell_type: "shell_command"`, the exec request still advertised
`exec_command`. Context size is accepted metadata, but this short request does
not prove compaction behavior or performance. Other published fields are not
individually isolated by this proof. The operator should compare the DeepSeek
row in `get_fleet_report.abTest` after deployment for runtime, calls per run, and
first-pass rate.

Planning failures include a fixed proxy diagnostic when saved body settings encountered a problem:
`refused.content_encoding`, `refused.too_large`, or `refused.not_json_object` names the first refusal.
Otherwise `upstream.<status>` names the last HTTP error (400 or above), including the proxy's
network-failure 502, even if a later retry succeeded. A refusal takes precedence.
`upstream.<status>` does not prove that a saved parameter caused the error: 401 and 429
are also errors. No body, header value, or key is included. Recovery errors retain their
identity and held profiles. With no saved parameters or proxy problem, no settings part is added.

## Turn limits

The runner resolves limits once at run start from the settings of each stage's
snapshot model. `turnLimits` can contain `planning`, `implementation`, `review`,
and `fix`; fix uses the implementation model. Only own model keys are read.

| Stage | Limit precedence |
| --- | --- |
| Implementation | Project `maxTurns`, model `turnLimits.implementation`, 50 |
| In-loop review | Model `turnLimits.review`, built-in default 30; no cap or budget sentence when the context has no `retryPolicy` |
| Second and roll-up review | Reviewer `maxTurns`, definition `maxTurns`, model `turnLimits.review`, built-in default 30 |
| Fix | Implementation model `turnLimits.fix`, 45 |
| Claude planning | Planning model `turnLimits.planning`, 50 |

The review model override is stored in the run's copied
`retryPolicy.reviewMaxTurns`, so prompts, calls and failure reporting agree.
A fallback model keeps the original stage's limit. Codex stages ignore saved
turn limits and receive no turn cap; their existing review budget sentence is
unchanged, except for an `otherRow` reviewer (the review check), whose prompt
names neither turns nor a time value and whose `max_turns` outcome gets one
turn-cap retry. Without saved settings or a configured run, existing limits apply.
The local full loop keeps `opts.maxTurns ?? 50` and no review policy.
