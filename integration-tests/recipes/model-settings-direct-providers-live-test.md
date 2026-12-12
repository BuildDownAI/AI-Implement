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

## Steps and asserts

1. Call `get_model_settings` and keep its complete answer for restoration.
   Call `get_project_stage_settings` for TEST and record the exact planning
   stage overrides, account, model and A/B toggle. Identify one direct Claude
   subscription model and one direct ChatGPT plan model and their signed-in accounts.
2. With `set_model_settings`, preserve every other model entry and save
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

5. Always restore the original model settings with `set_model_settings` and
   the recorded TEST planning stage with `set_project_stage`, including its
   A/B setting and nullable overrides. Read both back and compare with step 1.
   Remove pickup labels and cancel the test issues after recording evidence.
6. If either run fails: restore the settings and TEST stage, save no body
   parameter for that provider (remove any pre-existing body entry for its
   tested model if needed), and file a fix issue with the run link and failure.
   Report the cleanup delta from the original settings. Do not leave a failed
   provider's body parameter enabled. A successful unit test is not a substitute
   for this live proof.

After a failed planning run, read the `settings.<value>` part of the failure reason in the
run's issue comment. A `settings.refused.*` value identifies the proxy refusal;
`settings.upstream.<status>` reports an HTTP error, including network-failure 502, and does
not establish that the saved parameter caused it. Record the text for the repeat test.
