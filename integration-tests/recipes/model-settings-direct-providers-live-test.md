---
target: orchestrator
auth: admin session
timeout_minutes: 60
---

# Direct-provider model settings on TEST

Manual procedure after deploy on the testing orchestrator's TEST project.
Use the real Claude subscription and ChatGPT plan sign-ins held by the
orchestrator; no laptop sign-in is needed. Unit tests use fake upstreams;
this procedure proves provider acceptance with real subscription credentials.
Do not save body parameters for a ChatGPT plan model outside this test until it passes.

**A saved model entry applies to every project on the selected runner backend;
a save updates only the named model.** The per-backend, single-model API fixes
the whole-map loss observed on 2026-12-12, when this procedure removed an entry
saved by a different session. The cross-project risk remains for projects sharing
a backend: the test parameter for `gpt-6.1-sol` made a review call of project AII
fail that day. Follow
[Saving the map safely](../../docs/stage-agent-configuration.md#saving-the-map-safely).
Before step 2, get the operator's decision when a model under test is also used by
a real project on that backend, and run steps 2 to 5 only while no other project
can dispatch on that backend. Do not change TEST's backend during the test.

## Steps and asserts

The calls below show tool arguments; when using the tools service, put them inside
`args`. Reads require role `user` or `admin`; saves require role `admin`.

1. Choose and record the runner backend that TEST's runs will actually launch on:
   `fly-machines`, `github-actions`, or `local-docker`, accounting for runner-mode
   overrides. Use this same `backend` for every settings call below, and verify
   each test run launched on it.
   Call `get_model_settings({ backend })`. Identify one direct Claude subscription
   model and one direct ChatGPT plan model and their signed-in accounts. For each
   tested model, record its complete original entry or that it was absent, so
   cleanup can restore that model alone.
   Call `get_project_stage_settings` for TEST and record the exact planning
   stage overrides, account, model and A/B toggle.
2. Save each tested model separately with
   `set_model_settings({ backend, model, entry })`. For the Claude model, `entry`
   is its original entry (or an empty object if absent) with
   `body: { "stop_sequences": ["AII2340_STOP_SENTINEL"] }`; for the OpenAI model,
   use `body: { "metadata": { "test": "AII-2340" } }`. Preserve each entry's
   other fields. Each save replaces that model's complete entry and preserves
   every other model automatically; no whole-map write or read before every save
   is needed. Coordinate changes to the same model with other operators for the
   duration of the test.
   Read back with `get_model_settings({ backend })` and verify both entries.
   Claude sends `metadata`, `thinking`, `max_tokens` and `stream` itself, so
   those keys cannot prove a saved Claude parameter was added.
3. Set TEST's planning stage with `set_project_stage` to the Claude model,
   `agent: claude`, `provider: anthropic`, the Claude subscription account,
   and `abTest: false`. Read back the stage. File one small planning issue in
   TEST and add the planning pickup label. Wait via `get_issue_report_card`.
   Assert that the run used the selected model, ended with a non-empty plan,
   and has no `MODEL_SETTINGS_NOT_APPLIED` failure. Record its run/issue link.
4. Set the same stage to the ChatGPT plan model, `agent: codex`,
   `provider: openai`, the signed-in ChatGPT plan account, and `abTest: false`.
   Read back the stage and run a second small planning issue. Assert that it
   used this model, ended with a non-empty plan, and has no
   `MODEL_SETTINGS_NOT_APPLIED` failure. Record its run/issue link. This also
   proves the request is accepted through the proxy with the plan token;
   the meter refuses requests with `Content-Encoding`.

## Restore and failure handling

5. Always clean up on the recorded backend. For each model absent in step 1,
   remove its test entry with
   `set_model_settings({ backend, model, entry: null })`. For each model that
   already existed, restore only its recorded original entry with
   `set_model_settings({ backend, model, entry })`. Coordinate any intervening
   changes to that same model before restoring it. Other models are untouched.
   Restore the recorded TEST planning stage with `set_project_stage`, including
   its A/B setting and nullable overrides. Read the settings back with
   `get_model_settings({ backend })` and read back the stage to verify cleanup.
   List the runs of every project dispatched on that backend while the test
   entries were saved, and report each one.
   Remove pickup labels and cancel the test issues after recording evidence.
6. If either run fails: remove the test entries as in step 5, restore the TEST stage, save no body
   parameter for that provider (remove any pre-existing body entry for its
   tested model if needed, using
   `set_model_settings({ backend, model, entry })` with that entry’s other fields
   preserved), and file a fix issue with the run link and failure.
   Report the cleanup delta from the settings of step 1. Do not leave a failed
   provider's body parameter enabled. A successful unit test is not a substitute
   for this live proof.

After a failed planning run, read the `settings.<value>` part of the failure reason in the
run's issue comment. A `settings.refused.*` value identifies the proxy refusal;
`settings.upstream.<status>` reports an HTTP error, including network-failure 502, and does
not establish that the saved parameter caused it. Record the text for the repeat test.
