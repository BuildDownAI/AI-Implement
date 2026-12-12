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

**A saved model setting applies to every project on the orchestrator, and a save
replaces the whole map.** On 2026-12-12 this procedure removed an entry that a
different session saved during the test, and its test parameter for `gpt-6.1-sol`
made a review call of project AII fail. Follow
[Saving the map safely](../../docs/stage-agent-configuration.md#saving-the-map-safely).
Before step 2, get the operator's decision when a model under test is also used by
a real project, and run steps 2 to 5 only while no other project can dispatch.

## Steps and asserts

1. Call `get_model_settings`. Record which keys the test adds. For a key that is
   already in the map, record the fields that the test changes and the value of
   each such field before the test (or that the field was absent). Do not keep
   the full answer to write it back later.
   Call `get_project_stage_settings` for TEST and record the exact planning
   stage overrides, account, model and A/B toggle. Identify one direct Claude
   subscription model and one direct ChatGPT plan model and their signed-in accounts.
2. Call `get_model_settings` again immediately before the save. With
   `set_model_settings`, send that map with every other model entry unchanged and save
   `body: { "stop_sequences": ["AII2340_STOP_SENTINEL"] }` for the Claude model
   and `body: { "metadata": { "test": "AII-2340" } }` for the OpenAI model.
   Preserve each entry's other fields. Read back with `get_model_settings`.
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

5. Always remove the test entries: call `get_model_settings`, remove only the keys
   that the test added (or put back only the fields that the test changed, with the values recorded in step 1), keep
   every other entry as that read shows it, and save with `set_model_settings`.
   Never write back the map from step 1: an entry that was saved during the test
   would be removed. Restore the recorded TEST planning stage with
   `set_project_stage`, including its A/B setting and nullable overrides. Read both
   back. List the runs of every project that were dispatched while the test entries
   were saved, and report each one.
   Remove pickup labels and cancel the test issues after recording evidence.
6. If either run fails: remove the test entries as in step 5, restore the TEST stage, save no body
   parameter for that provider (remove any pre-existing body entry for its
   tested model if needed), and file a fix issue with the run link and failure.
   Report the cleanup delta from the settings of step 1. Do not leave a failed
   provider's body parameter enabled. A successful unit test is not a substitute
   for this live proof.

After a failed planning run, read the `settings.<value>` part of the failure reason in the
run's issue comment. A `settings.refused.*` value identifies the proxy refusal;
`settings.upstream.<status>` reports an HTTP error, including network-failure 502, and does
not establish that the saved parameter caused it. Record the text for the repeat test.
