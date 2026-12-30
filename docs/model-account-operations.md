# Model account operations

A ChatGPT plan profile works on public and private repositories. Claude subscription profiles run managed stages from a stored setup-token resolved through a protected-secret reference, without reserving an account (ADR 049).

Operator procedures for hosted model accounts. The command is `src/model-account-cli.ts`, run on the orchestrator
machine as `node dist/model-account-cli.js <command> --profile <id>`.

## Add an account profile

On Models & providers an admin adds a profile with the form (`POST /api/model-accounts`). Add the profile first, then set its key or connect its plan account ([API credentials](#api-credentials), [ChatGPT plan accounts](#chatgpt-plan-accounts)). The form asks for:

| Field | Meaning |
|---|---|
| Name | A label for the account behind the profile, stored as `identity`. Nothing at run time depends on it, and it can be changed later |
| Agent | `claude` or `codex` |
| Provider | `anthropic`, `openai`, `openrouter` or `bedrock` |
| Authentication | `anthropic-api-key`, `openai-api-key`, `openrouter-api-key`, `codex-subscription`, `claude-subscription` or `bedrock` |

To add OpenRouter, enter a Name, choose either `claude` or `codex` as Agent, `openrouter` as Provider and `openrouter-api-key` as Authentication, then click **Add account profile**. In its row, enter the key and click **Set key**; use the same control to replace it or **Remove key** to delete it (the [adopted accounts](#adopt-the-openrouter-key), and any account that points at their key reference, are the exception). The badge shows **set** after saving; the saved key is never displayed. The orchestrator can also create both OpenRouter profiles from `OPENROUTER_API_KEY` in its own environment (see [Adopt the OpenRouter key](#adopt-the-openrouter-key)). Select the profile in Orchestrator stage defaults or the project's Agents tab; the model field takes an OpenRouter model ID (for example, `anthropic/claude-sonnet-4`). Illegal combinations show the server's validation error and leave the form values available to correct.

The page makes the profile ID from the Name: lowercase, each run outside `[a-z0-9._-]` replaced by `-`, leading and trailing hyphens removed, then leading punctuation removed so the ID starts with a letter or digit. It cuts the result to 64 characters and uses `account` when nothing is left. When an ID is loaded already, it adds `-2`, `-3`, …, shortening the base so the entire ID stays within 64 characters. If another admin creates the same ID before submission, the form shows the route's error message.

The ID is the profile's key and never changes. A caller of the route itself sends its own `profileId`; use lowercase letters, digits, `.`, `_` or `-`, starting with a letter or digit, because the fallback reference `model-account:<profileId>` is lowercase-only (`MODEL_ACCOUNT_REF_PATTERN`, `src/model-credentials.ts`).

## Edit an account profile

The table reads Name, Agent, Provider, Authentication, Status, Readiness and API key, with the immutable profile ID below the Name. For an admin, **Edit** changes the Name and status (`active`, `disabled` or `archived`); **Save** sends only changed `identity` and `status` fields to `PATCH /api/model-accounts/:id`, and **Cancel** discards the edit. An archived row also has **Delete** ([Delete an account](#delete-an-account)). Non-admins have no Edit or Delete action and no add form. The tool `update_model_account` makes the same change to the name and status ([mcp-server.md](mcp-server.md)). Name, Status, Save and Cancel are disabled while saving; a failed save keeps the draft available to retry. Stage edits, profile drafts and unsubmitted keys survive account refreshes, as do focus on profile editing controls and the Name selection.

The admin-only route may accept `identity`, `agent`, `provider`, `authMode`, `credentialRef` and `status`; any other key is a 400. It copies the current head, applies the body, and saves a new revision (`patchModelAccountAction`, `src/admin.ts`). The credential reference is kept unless the body sets `credentialRef` to `null`. A body that sets the reference of an [adopted OpenRouter account](#adopt-the-openrouter-key) on any other account answers 409, on create as on edit. The profile ID is the path and cannot change: stage defaults, credential references and run attribution store it. The same validation as create applies (`validateProfileInput`, `src/agent-config-store.ts`).

- **Readiness.** Credential readiness comes from the profile's own credential status (`accountStatus`, `src/admin.ts`), whether or not any project uses it. Every active profile is usable by every project; disable or archive a profile to stop its use.
- **Every stage needs a profile.** A configured project needs a usable profile for each of planning, implementation and review (`STAGE_NAMES` loop in `resolveStageAgentConfig`, `src/agent-config.ts`). A stage with an unknown, disabled or archived profile, or one whose agent or provider does not match the stage, throws. A project that wants Codex only for review must still give planning and implementation a profile.

## Delete an account

An admin can remove an account that was created by mistake: press **Delete** on its archived row on Models & providers and confirm, send `DELETE /api/model-accounts/:id`, or call the tool `delete_model_account` ([mcp-server.md](mcp-server.md)), which does the same delete. Only an archived account that was never used and holds no stored key or key binding is deleted. There is no force option and no undo. One transaction removes the account, its revisions and its pairing codes. The delete removes no stored key and signs no ChatGPT plan out. It answers 200 `{ profileId, deleted: true }` and logs `[admin] model-account delete actor=<actor> profile=<profileId>`.

The first of these five refusals that applies is the answer:

| Answer | When |
|---|---|
| 404 `account profile not found` | No account has this ID |
| 409 `only an archived account can be deleted` | The account is `active` or `disabled` |
| 409 `this account is created from the environment and cannot be deleted` | The ID starts with `adopted-env-`. The account would be created again from the environment, so keep it `disabled` or `archived` |
| 409 `remove the stored key first` | A stored key or a key binding exists for `model-account:<profileId>` or for the `credentialRef` of any revision, also one that was detached with `"credentialRef": null` |
| 409 `the account was used and cannot be deleted; keep it archived` | A model account reservation, ChatGPT plan record (also after sign-out), credential grant, invocation attribution, stored stage setting (any revision, orchestrator or project) or run configuration snapshot names the account |

Stage settings and snapshots are searched as text for the quoted ID. An account whose ID equals another word in that JSON, such as `codex`, `claude` or `openai`, can be refused although nothing uses it.

To clear a stored key before the delete:

- For a key at the account's current reference, or at `model-account:<profileId>` after a detach, press **Remove key**. When the account has no `credentialRef` and another account uses `model-account:<profileId>`, this answers success and removes nothing.
- For a key at another detached reference, check that no other account uses it, set it again with `PATCH` `{ "credentialRef": "<reference>" }`, then press **Remove key**.
- For a Bedrock key, which **Remove key** does not handle, use `secret-delete` ([API credentials](#api-credentials)).

A key that another account still needs stays, and so does the account. The same applies to an account that ever pointed at the key reference of an [adopted OpenRouter account](#adopt-the-openrouter-key), while that key is stored.

## ChatGPT plan accounts

A `codex-subscription` profile uses a ChatGPT plan record. The profile must exist and be active. Following OpenAI's
self-hosted VM procedure, you sign in on a laptop and copy the record to the orchestrator over SSH. The orchestrator
keeps its own host id and owns all later refreshes.

### 1. Sign in on a laptop

```bash
node dist/chatgpt-plan-login.js login --record ./chatgpt-plan.json
```

The browser opens OpenAI's sign-in. The record is saved to the path you gave.

### 2. Copy the record and import it

The record goes over stdin, never argv. The command refuses a record on the command line.

```bash
fly ssh console -a <orchestrator-app> -C "node dist/model-account-cli.js chatgpt-import --profile <id>" < ./chatgpt-plan.json
```

Import validates the record (shape and the `chatgpt.tokens.use.direct` scope), replaces `extAgentHostId` with the
orchestrator's host id (the `settings` row `chatgpt_plan_host_id`, created on first use; a host id in the file is
ignored), stores it encrypted, and requests one refresh. It writes nothing when the profile is unknown, not
`codex-subscription`, or not active. Delete the laptop file afterwards.

The session key derives from `RUNNER_TOKEN_SECRET`. If it is unset, import exits non-zero and names the variable.
**Rotating `RUNNER_TOKEN_SECRET` makes stored records unreadable: sign in again and import again.**

### 2b. Or connect with a pairing code (AII-1501)

Instead of steps 1 and 2, an admin can open Models & providers, press **Connect ChatGPT plan** on the `codex-subscription` row, and run the command it shows on the computer (`npx --yes https://<host>/downloads/chatgpt-plan-login-<hash>.tgz connect --orchestrator https://<host> --record <path>`). The command needs only Node on that computer: no checkout of this repository and no `npm run build`. The helper asks for the code without echo (a terminal is required; the code never goes in argv), signs in, uploads the record, and removes the laptop's tokens **without revoking them**. Revoking would kill the orchestrator's copy, and tokens kept on the laptop would be refreshed there, so the orchestrator would see a reused refresh token and report `reauth_required`. `clientId`, `extAgentHostId` and `host-id` stay, so the next `login` reauthorizes the same client. `--orchestrator` must be `https://` (`http://` only for `localhost`).

A team or business ChatGPT plan needs a global admin (not always the workspace owner) to allow the app first; see [chatgpt-plan-sign-in.md](chatgpt-plan-sign-in.md#before-you-start-a-team-or-business-plan).

- **Mint.** `POST /api/model-accounts/:id/chatgpt-pairing` (admin-only, needs an active `codex-subscription` profile and `RUNNER_TOKEN_SECRET`) returns `{ code, expiresAt, command }` once. The table `chatgpt_pairing_codes` keeps the SHA-256 hash, profile id, expiry (15 minutes), and used time. Minting again invalidates that profile's unused codes.
- **Upload.** `POST /api/chatgpt-pairing/upload` takes `Authorization: Bearer <code>` and the record JSON (64 KB limit). It sits outside the admin session gate; the code is its only authentication. The code is marked used in the lookup statement, before the body is read or the import runs, so **any refused upload (bad JSON, failed validation, wrong profile state, oversize) spends the code** and the operator mints another. Unknown, expired, used and superseded codes all get the same 401. At upload time the profile must still be active and `codex-subscription`. The import is the same function `chatgpt-import` uses, and the response carries only the `chatgpt-status` fields: `email`, `secondsLeft`, `lastRefresh`. If the refresh request fails, the record is still stored and `lastRefresh` is `not requested`.
- **If the response is lost** after a successful upload, the laptop still holds tokens the orchestrator now owns. Run `logout` on the laptop or delete the record file; do not refresh it.
- **Status.** `GET /api/model-accounts/:id/chatgpt-status` (admin-only) returns `{ connected, email, secondsLeft, lastRefresh }` and never a token; a store failure answers 500 with a fixed error.
- Sign-out stays on the CLI (`chatgpt-logout`).

### 3. Check status

```bash
fly ssh console -a <orchestrator-app> -C "node dist/model-account-cli.js chatgpt-status --profile <id>"
```

Prints email, subject, the first 10 characters of the client id, host id, seconds left on the access token, and the
refresher's last outcome. It never prints a token.

Admins can read the same state over HTTP: `GET /api/model-accounts/:id/chatgpt-status` (admin-only) returns `{ connected, email, secondsLeft, lastRefresh }`, never a token.

### 4. Sign out

```bash
fly ssh console -a <orchestrator-app> -C "node dist/model-account-cli.js chatgpt-logout --profile <id>"
```

Revokes the refresh token at OpenAI's `revocation_endpoint`, then stores a record without tokens. The tokens are
removed whether or not revocation succeeds; the output says `revocation confirmed` or `revocation not confirmed`.

Sign-out and status also work on a disabled or archived profile, so you can revoke the session of a retired account. Import requires an active profile.

If it was not confirmed, disconnect the app in ChatGPT settings.

### `reauth_required`

The refresher reports `reauth_required` when OpenAI rejects the refresh token (revoked, reused, or expired), the stored
record is corrupt, or it was sealed under another `RUNNER_TOKEN_SECRET`. Nothing can recover it on the orchestrator:
sign in again on the laptop (step 1), then import again (step 2).

## Hosted-run dependencies

`src/model-auth-runtime.ts` composes the dependencies a hosted (configured) run needs. Three facts matter to an operator:

- **Protection key.** The Fly protection key is derived, not a new secret: HKDF-SHA256 over `RUNNER_TOKEN_SECRET`, salt `ai-implement`, info `ai-implement/model-auth-protection-key/v1`, 32 bytes (`deriveModelAuthProtectionKey`, `src/model-session-keys.ts`). The info label differs from the hosted session key's (`ai-implement/model-session-key/v1`), as ADR 009 requires, so the two keys are never equal. It travels base64url-encoded. With `RUNNER_TOKEN_SECRET` unset there is no key. Rotating the secret changes both keys.
- **API-key, Claude subscription and Bedrock profiles resolve from encrypted storage.** `src/model-protected-secrets.ts` stores each credential in `model_protected_secrets`, sealed with AES-256-GCM under a key derived by HKDF from `RUNNER_TOKEN_SECRET` (info `ai-implement/model-protected-secret-key/v1`, distinct from the session and protection labels) and bound to the exact `model-account:` reference as authenticated data. An active profile whose reference has a stored row prepares as `ready`. A missing key, row or reference, a malformed value, a bad tag, a changed `RUNNER_TOKEN_SECRET` or a swapped reference is unavailable: the profile prepares as `authentication-required`, with a fixed failure code and no value in errors. There is never an ambient fallback key. Rotating `RUNNER_TOKEN_SECRET` requires re-importing the credentials. Import and delete are described in [API credentials](#api-credentials).
- **Scope of this slice.** Claude subscription profiles prepare from stored setup-tokens, Codex subscription profiles from plan records, and API-key and Bedrock profiles from protected secrets. No model account is reserved. A repo image override (`.ai-implement/image.yml`) is refused on Fly. No new environment variable is involved.

## API credentials

Import and remove API-key and Bedrock credentials with `secret-import` and `secret-delete` (AII-1422). The value enters only through stdin, never argv. Output is the reference and a fixed result (`ref=model-account:<name> secret-import ok`); failures print fixed text and never a value. Browser entry also exists (AII-1500): on Models & providers an admin can add a profile and, for `openai-api-key` and `anthropic-api-key` profiles, set or remove a write-only key, or for `claude-subscription` profiles, a write-only setup-token. It uses `PUT` / `DELETE /api/model-accounts/:id/credential` with body `{ "apiKey": "..." }`, writes through the same store as `secret-import`, uses the profile's `credentialRef` or else `model-account:<profileId>` (saved as a new revision), and answers `{ ref, result }` only. When the profile has no `credentialRef` and another profile already uses the fallback reference, `PUT` answers 409 and writes nothing, and `DELETE` is a no-op success. `DELETE` for an account that uses the key reference of an [adopted OpenRouter account](#adopt-the-openrouter-key) answers 409 and removes nothing. A failed revision save restores a row that existed before the request. `bedrock` is refused with 400, a profile id that does not fit the reference pattern is refused rather than transformed, and 503 means `RUNNER_TOKEN_SECRET` is unset. `GET /api/model-accounts` reports `credentialSet` and `credentialUpdatedAt`, never the reference or value.

- **Import.** Over Fly SSH, pipe the value in. An API key is the whole of stdin; one trailing newline is dropped and nothing else is trimmed:

  ```bash
  printf '%s' "$KEY" | fly ssh console -a <orchestrator-app> -C "node dist/model-account-cli.js secret-import --ref model-account:team-key"
  ```

  A Bedrock credential is a JSON object on stdin with `region`, `accessKeyId`, `secretAccessKey` and optional `sessionToken`. Stdin that parses as a JSON object is always read as a bundle, so an API key that is itself JSON object text cannot be imported. The reference must match `model-account:` followed by lowercase letters, digits, `.`, `_` or `-`. A bad reference or value, or an unset `RUNNER_TOKEN_SECRET`, fails before anything is written.
- **Replace.** Importing again to the same reference overwrites the stored value.
- **Delete.** `node dist/model-account-cli.js secret-delete --ref model-account:team-key` refuses a key that was stored on Models & providers and has a destination binding; remove it there or with `DELETE /api/model-accounts/:id/credential`. For an unbound key, it removes the row and succeeds when none exists. Afterwards the profile prepares as `authentication-required`. The key references of the two [adopted OpenRouter accounts](#adopt-the-openrouter-key) are the exception to key removal.
- **Backup and restore.** Rows are sealed under a key derived from the current `RUNNER_TOKEN_SECRET` and bound to their reference. A restored database works only under the same secret, and a row copied to another reference fails authentication.
- **Rotation.** Rotating `RUNNER_TOKEN_SECRET` orphans every stored credential. Re-import each one after the rotation.

### OpenRouter API credentials

`OPENROUTER_API_KEY` is a reserved name; do not use it in a project's Extra Env or as a forwarded secret name. The orchestrator's own Fly secret of the same name is separate: it is read only to [adopt the key](#adopt-the-openrouter-key).

For an `openrouter-api-key` profile, the selected model environment contains these four values:

| Variable | Value |
| --- | --- |
| `ANTHROPIC_BASE_URL` | `https://openrouter.ai/api` |
| `ANTHROPIC_AUTH_TOKEN` | The selected API key |
| `ANTHROPIC_API_KEY` | Empty string |
| `OPENROUTER_API_KEY` | The selected API key |

The endpoint is fixed in code; inherited endpoints and credentials cannot override it. During a stage call the stage executor rewrites `ANTHROPIC_BASE_URL` to its loopback meter origin, and the meter forwards every path to that fixed endpoint. Claude Code uses the bearer token, with the Anthropic API key explicitly empty. Codex reads `OPENROUTER_API_KEY` through its dedicated OpenRouter provider. Other auth modes receive no OpenRouter key. Direct `anthropic-api-key` and `claude-subscription` calls receive the loopback proxy origin as `ANTHROPIC_BASE_URL` only when their model has saved body parameters; the upstream is `https://api.anthropic.com`, with no sticky-routing header. Bedrock with saved body parameters is refused. Configured repository processes (install, setup, verify and teardown) receive neither the key nor the endpoint.

The model name passes through unchanged: use an OpenRouter model ID such as `anthropic/<model>`. Environment tests cover construction and stripping; a post-landing operator run against the pinned Claude Code version remains the integration proof.

A Claude Code run on OpenRouter stores the OpenRouter cost measured by the stage executor's loopback meter, not Claude Code's own reported session cost. When the reply body gives no call id, the meter takes it from the `x-generation-id` reply header; a body id always wins. In a stream with no terminal Responses event that carries a cost, the cost comes from the last event whose root (no `response` envelope) carries `usage.cost`; a terminal Responses cost wins over a root cost. The meter reads the real per-call cost from OpenRouter's replies and sums it; zero calls, or any call without a cost, gives `null` / `unavailable`, and a reply with a status of 400 or more contributes no cost (it still appears as a failed provider-use try). This applies to the recorded attribution and to the returned or thrown telemetry alike; tokens, cache tokens and outcome are unchanged. Claude runs on Anthropic or Bedrock are unaffected.

### API keys and Codex stages

An `openai-api-key` profile works for every Codex stage, including review and planning, which run `codex app-server`. The invocation env carries the key as `CODEX_API_KEY`. `codex exec` reads that variable directly. The app-server path has no `auth.json`, and its built-in `openai` provider does not read the variable, so the executor selects a provider named `openai_api_key` whose `env_key` is `CODEX_API_KEY` (`base_url` is the loopback proxy origin + `/v1` for saved body parameters, otherwise `OPENAI_BASE_URL` when the invocation sets an allowed one, else `https://api.openai.com/v1`). A proxied `codex exec` call also selects this API-key provider. A selected `OPENAI_BASE_URL` together with the direct proxy is refused before spawn with `MODEL_SETTINGS_NOT_APPLIED`. The provider is chosen the same way in the view's `config.toml`, the argv and the thread request. `CODEX_API_KEY` stays in the shell-environment exclusion list, so the Codex process has the key and the commands the model runs do not. A run without `CODEX_API_KEY` in its env keeps the built-in provider.

Direct ChatGPT plan calls with saved body parameters use the same proxy URL in their
provider argv and generated `config.toml`, forwarding to `https://api.openai.com`.
Both direct Codex providers disable websockets. Direct calls without saved body
parameters keep their existing route. Direct proxies preserve executor-reported cost
and record no OpenRouter generations; credentials remain unchanged request headers
and are never logged or stored by the proxy. Claude Code's own `metadata`, `thinking`,
`max_tokens` and `stream` override saved values. See the
[post-deploy TEST recipe](../integration-tests/recipes/model-settings-direct-providers-live-test.md)
before saving ChatGPT plan body parameters.


An `openrouter-api-key` profile selects the `openrouter` provider (`name = "OpenRouter"`) for both `codex exec` and `codex app-server` (planning and review), including the generated `config.toml` and thread request. Its fixed code endpoint is `https://openrouter.ai/api/v1`, with `env_key = "OPENROUTER_API_KEY"`, `wire_api = "responses"`, `requires_openai_auth = false` and `supports_websockets = false`. The model ID passes unchanged, for example `openai/<model>` or an open model ID. The URL never travels through `OPENAI_BASE_URL`; that variable still permits only the existing local test endpoints. `OPENROUTER_API_KEY` and the shared invocation environment’s `ANTHROPIC_AUTH_TOKEN` alias are excluded from model-run shell commands. Live compatibility with the pinned Codex requires an operator test; the unknown-model metadata warning for non-OpenAI models is accepted.

The stage executor routes every OpenRouter call, for both Codex and Claude, through one loopback meter per invocation, shared across internal retries and closed in `finally`. The meter reads usage from OpenRouter's replies; see [pipeline architecture](pipeline-architecture.md#openrouter-usage-meter) for the meter and [OpenRouter metering and cost](stage-agent-configuration.md#openrouter-metering-and-cost) for routing, cost reporting and startup fallback.

## Check which profile a run used

Open the run's GitHub Actions log (the `implement` or `plan` job, step `Run pipeline` or `Run planning`) and search for `[model-auth]`. `src/run-autonomous.ts` prints one line per credential checkout, checkpoint and finish:

```
[model-auth] {"operation":"checkout","profileId":"anthropic-aii","status":"ok"}
[model-auth] {"operation":"checkout","stage":"review","profileId":"openai-codex","status":"ok"}
[model-auth] {"operation":"finish","stage":"review","profileId":"openai-codex","status":"ok"}
```

Each line is one JSON object:

- `operation` is `checkout`, `checkpoint` or `finish`.
- `profileId` is the account profile the credential came from. Compare it with the profile you configured for the stage (see [Add an account profile](#add-an-account-profile)). The log shows the id, not the provider or identity behind it.
- `status` is `ok` or `failed`. A `failed` line also carries a `category`.
- `stage` names the stage the credential was for, and appears only when exactly one stage binding in the run's grant uses that profile (the `review` lines above). A profile bound to several stages prints no `stage`, because the line cannot say which of them it served (the `anthropic-aii` line above). A line without `stage` therefore does not mean the main stage: to find which stage it served, check the stage bindings of the run's grant for that `profileId`.

`status: "ok"` on `checkout` means the credential reached the runner. It does not prove the provider accepted the key: a provider error, for example `401 Unauthorized`, appears later in the same log.

`[model-auth] finish failed: <category>` means returning one profile's credential failed. `[model-auth] dispose failed: <category>` is logged after every credential was returned, when closing the run's model-auth client fails. They print a category, never a value.

These lines appear only for hosted credentials, so an empty search does not mean no profile was used.

## Claude subscription accounts

[ADR 049](adr/049-claude-subscription-profiles-hold-a-setup-token.md) records the 2026-11-07 operator decision: a managed `claude-subscription` profile holds the long-lived value produced by `claude setup-token`. The orchestrator resolves the stored setup-token through the profile's protected-secret reference. Two runs can share the same profile; neither takes a reservation or reads historical session-store rows.

Import the token on the orchestrator with `node dist/model-account-cli.js secret-import --ref model-account:<name>`. Supply the token value on stdin, never in argv. Use the profile's configured `credentialRef` (for example, `model-account:<name>`); importing a secret does not configure that reference. This uses the existing protected-secret store in `model_protected_secrets`, with the same protection and rotation requirements as [API credentials](#api-credentials).

Admins can set, replace or remove the profile's setup-token using the write-only **Set key** / **Remove key** controls on **Models & providers**. The set/not-set badge reports whether a protected credential is stored; saved tokens are never read back into the field. Readiness requires a configured reference and a stored row; row presence does not prove that the provider accepts the token.

The supported setup-token checkout shape is `{ kind: "claude-oauth-token", token }`, delivered to the runner as `CLAUDE_CODE_OAUTH_TOKEN`. Managed checkout requires no owner generation; setup-tokens need no refresh. Missing secrets, decryption failures and an unset `RUNNER_TOKEN_SECRET` prepare as `authentication-required` with the fixed code `session_unavailable`. Local `local-login` subscription runs retain the `session` kind and `authDir`.

## Adopt an environment credential

The admin tool `import_environment_credential` (no arguments, through MCP or
`POST /api/tools/import_environment_credential` with `{ "args": {} }`) imports the
credential as an ordinary account profile named `Adopted environment credential`.
It does not change stage defaults, project grants, or project modes. Repeating
the import returns `already-imported` (200) without writing when the stored
credential opens. If the stored credential is missing or unreadable, the tool
reseals the value from the current orchestrator environment and returns `created`
(201), as it does for a new import. Responses contain neither the credential
value nor its stored reference.

To also configure stage defaults, run `node dist/model-account-cli.js adopt-env`
on the orchestrator with no arguments.
It reads `CLAUDE_CODE_OAUTH_TOKEN` first, then `ANTHROPIC_API_KEY`. When both are
present, the token wins and the command reports that the key was ignored. Bedrock
is outside this migration. `RUNNER_TOKEN_SECRET` must be set before adoption can write.
The BuildDown control plane applies `stageDefaults` through the admin tool
`apply_creation_settings`. The same call accepts `repoPromptFiles`: `ignore`
selects ignoring the prompt text and model in repository `PLANNING.md` and
`WORKFLOW.md`; `use` selects using those files. It is stored as the settings-table
row `repo_prompt_files`, with no environment seed. `getRepoPromptFiles()` defaults
to `use` for a missing row, unknown value, or database error. Each name reports
its own result: `applied` when written, `unchanged` when already stored,
`unsupported` / `invalid_value` for other values, or `skipped` /
`resolution_failed` if storage fails, without failing the other names.

The command creates `adopted-env-claude-subscription` or
`adopted-env-anthropic-api-key`, stores the value encrypted at the matching
`model-account:<profile-id>` reference, and configures planning, implementation
and review with that profile, agent `claude`, provider `anthropic` and the built-in
`DEFAULT_MODEL`. Each stage uses 90 minutes because configured stages require a
timeout. It creates no project grants and changes no existing project mode.

Output lists each stage and profile id, never the credential. Existing configured
defaults are a no-op, including when the environment no longer has the credential;
the output reports their existing profile ids. A legacy defaults row is replaced
with a configured revision. An active compatible adopted profile is reused without
another profile revision; a disabled or archived adopted profile is refused, including
when existing defaults reference it. Identifier or reference collisions fail without
changes. Adoption writes are atomic.

Verify with authenticated `GET /api/agent-defaults`: `configured` is true, `mode`
is `configured`, and all three stages name the adopted profile. New projects start configured when defaults are on; existing projects keep their mode. To roll back, revert the defaults and disable or archive the
profile on Models & providers (an adopted profile cannot be deleted, see [Delete an account](#delete-an-account)); if its encrypted credential is no longer needed,
remove it with `secret-delete` while it remains unbound. If a later key save on
Models & providers established a binding, remove the key there or with
`DELETE /api/model-accounts/:id/credential`. Rotating `RUNNER_TOKEN_SECRET` requires re-importing it
with `secret-import`, the profile's credential editor, or
`import_environment_credential` when the credential is still available in the
orchestrator environment. The tool and `adopt-env` share the same import and
repair logic. When replacing legacy defaults, `adopt-env` repairs a missing or
unreadable credential from the environment before configuring the stages;
already configured defaults remain a no-op, so use the tool to repair their
credential.

### Adopt the OpenRouter key

The creation setting `openRouterAccount`, with the one value `adopt`, stores the
orchestrator's `OPENROUTER_API_KEY` as two active `openrouter-api-key` profiles:

| Profile id | Agent |
|---|---|
| `adopted-env-openrouter-claude` | `claude` |
| `adopted-env-openrouter-codex` | `codex` |

Call `apply_creation_settings` with
`{ "args": { "settings": { "openRouterAccount": "adopt" } } }`. On Fly, set the key
as a secret on the orchestrator app and call the tool after the machine restarts.
Never send the key as a tool argument, because Restate journals tool arguments.

Each profile holds its own encrypted copy at `model-account:<profile-id>`, under
the same `RUNNER_TOKEN_SECRET` rule as the Claude adoption. The setting is
independent of `stageDefaults`, works whether or not defaults are configured, and
sets no stage default or model: select the profiles per project or in the
orchestrator defaults.

| Answer | Meaning |
|---|---|
| `applied` | A profile was created, or a stored copy was written because it was missing, unreadable, or differed from the environment key |
| `unchanged` | Both stored copies already match the environment key |
| `skipped` / `no_credential` | `OPENROUTER_API_KEY` is not set |
| `skipped` / `adopted_profile_disabled` | One or both adopted profiles are disabled or archived |
| `skipped` / `resolution_failed` | `RUNNER_TOKEN_SECRET` is not set, an adopted id or reference is already used by something else, or storage failed |
| `unsupported` / `invalid_value` | The value is not `adopt` |

A `skipped` or `unsupported` answer changes nothing; both profiles are written in
one transaction.

- To change the key, change the environment secret and apply the setting again.
  The environment key also replaces a value an admin set on an adopted profile.
- The environment is the source of the key, so the stored key of these two
  profiles cannot be removed: disable the account to stop it. The refusal applies
  to the key reference (`model-account:<adopted-profile-id>`), not only to the
  account id: `secret-delete` and `DELETE /api/model-accounts/:id/credential`
  refuse for every account that points at it, and Models & providers shows no
  **Remove key** button. An adopted account whose `credentialRef` is `null` falls
  back to its own reference, so it refuses too. Disabling either profile stops the
  adoption of both, so the other one also keeps its old key until both are active
  or an admin sets its key by hand.
- `POST /api/model-accounts` and
  `PATCH /api/model-accounts/:id` answer 409 when they set one of these two
  references on any account but its own. An account that already points at one can
  still be renamed, disabled or detached with `"credentialRef": null`.

## Adopting existing projects

Existing projects keep their mode. To configure projects without a stored row, an operator can run `adopt-projects`, which needs configured defaults; `set_project_agent_mode` also accepts a project that sets all three stages itself, even when the defaults are off:

```bash
npx tsx --env-file-if-exists=.env src/model-account-cli.ts adopt-projects --dry-run
npx tsx --env-file-if-exists=.env src/model-account-cli.ts adopt-projects --project PROJECT_KEY
```

Run `adopt-env` first to establish configured defaults. Each project line reports the outcome and each stage's model and source. Adoption reads `.ai-implement/config.yml`, `WORKFLOW.md` and `PLANNING.md` at one commit resolved from the configured dispatch branch (`mapping.defaultBranch`). Implementation and review prefer `models.implement` / `models.review`, then observable `mapping.extraEnv.CLAUDE_MODEL` on Fly/local, then WORKFLOW front matter. Planning prefers that mapping model on Fly/local, then PLANNING front matter. Legacy GitHub Actions does not receive mapping Extra Env, so adoption ignores it on that backend. Stages without a repository model retain the legacy `DEFAULT_MODEL` fallback (shown as `DEFAULT_MODEL` in the report). Each effective legacy model becomes a stage override when it differs from configured defaults; matching models need no override. If repository reads fail, the report says “model not carried” and all stages inherit defaults.

Runner-only environment settings (for example, Fly secrets, image environment, or GitHub Actions variables/secrets) are not observable through these readers. Adoption cannot preserve those unknown model overrides; inspect the preview against your runner configuration before adopting projects. The command does not read credentials or guess their values.

Readiness must pass for every effective execution backend. Failed checks are reported by code. Dry-run performs the same inspection without writes. Already configured projects and projects with stored legacy rows are skipped. After readiness, adoption rechecks that branch head before synchronously revalidating local inputs and writing. An observed push or disappeared branch reports `inputs_changed`; retry to inspect the new snapshot. A failed final revision check reports `repository_unavailable` without writing or replacing the checked candidate. Dry-run uses the same guard. This last GitHub observation does not lock remote pushes: a push after it is a later repository change. Repeating the command is safe; changes during inspection refuse the guarded write. Every active account profile remains usable by every project; adoption changes no profiles or credentials.

After adoption, gap-fill runs read the snapshot, not config.yml at the PR head. Repository model changes no longer select a configured run's model. To roll back, use the admin tool `set_project_agent_mode` with mode `legacy`; future adoption runs preserve that mode.


### Stage fallback accounts

On Models & providers, use Add account and Move up/Move down in the Orchestrator stage defaults card, then Save. This sets the stage's ordered `accounts: [{ accountProfileId, model }]` list in the stage defaults configuration (see [stage agent configuration](stage-agent-configuration.md)). The first account is primary; later accounts are fallback candidates, in order. Profiles must be configured and authorized in the run grant. Implementation and review switch once per account after a usage limit, authentication failure or configuration failure (`ACCOUNT_USAGE_LIMIT`, `PROVIDER_AUTH`, `PROVIDER_CONFIG`), preserving workspace changes and reporting the account that actually ran. Planning switches too, even when planning is the stage under test: after a usage limit, authentication or configuration failure, the failed study or plan call is repeated on the next unused account after its comment files are removed. Every stage uses one fallback order: its own account, then the other A/B row, then the remaining accounts (row 1 carries entry 2, row 2 carries entry 1). An entry on entry 1's own account is the other A/B row alone: row 1 leaves it out of its list and row 2 does not prepend entry 1, so the same account never appears as an account fallback for row 1 and supplies no `otherRow` mark for that pair. For planning and review, the entry of the other A/B row carries `otherRow: true` when that stage is under A/B test and the entry is usable and can supply a different model or provider; the mark tells the plan check or the review check that the test is on. With a marked entry, the `plan-check` call uses the first entry whose model differs from the planner's current model — the overload fallback when one is active, otherwise the moved-to account's model, otherwise the stage model — as a fixed account and never switches, so it never reviews the planner's own model. An account the planner has already used stays eligible; with no entry whose model differs it uses the stage's own (possibly moved-to) account. Without a planning A/B record the list still holds the remaining eligible accounts in order, with no entry marked, so the plan check uses the stage's own (possibly moved-to) account and model. The list is absent on GitHub Actions, and an issue that names its planning model keeps none. The `review-check` reviewer call passes `otherRow` too and does not switch accounts: with a marked review entry it uses a different model, without one it uses the stage's own account and model. When that first call fails on `ACCOUNT_USAGE_LIMIT`, `PROVIDER_AUTH` or `PROVIDER_CONFIG`, the review step repeats it once without `otherRow`, on the stage's own selection. Exhaustion names all exhausted profile ids; a checkout failure stops with its own authentication or recovery error.

On a project's Agents tab, **Fallback account profile** on the implementation, planning or review stage
names a second account paired with **Fallback model**. It becomes entry 2 of that
project's account list, ahead of the orchestrator defaults, and row 2 of the A/B test.
Its agent, provider and authentication come from the profile, so the fallback model
may use a different provider from entry 1. The same field is accepted by the
`set_project_stage` tool as `fallbackAccountProfileId`. The named account must be an
active, compatible profile; when it is a different account, the fallback model is not
also used as an overload fallback on entry 1.

The named account may be entry 1's own account when **Fallback model** differs from
entry 1's effective model. Such an entry is the other A/B row only: row 2 runs it with
its own model, while row 1 never lists it as an account fallback, because the same
account cannot help after a usage limit, an authentication failure or a configuration
failure. Instead, each row's fallback model is the other row's model on that account
(see [stage agent configuration](stage-agent-configuration.md)). A save with the same account and the same model is refused, naming the stage
and saying that the fallback account must differ when the fallback model equals entry
1's model. A later save or field clear that makes the two models equal is refused too,
and dispatch continues to run row 1 when a defaults change produces that state.

OpenRouter profiles use provider `openrouter` and auth mode `openrouter-api-key` with either `claude` or `codex`, on every backend. Create the profile and set its write-only key on Models & providers (see [Add an account profile](#add-an-account-profile)). In orchestrator defaults, an OpenRouter entry may follow a subscription in any order the operator chooses, so a plan that hits its limit can continue on the BuildDown OpenRouter account. Claude Code routing uses the environment described in [OpenRouter API credentials](#openrouter-api-credentials); Codex routing is delivered ([AII-1893](https://linear.app/eudoxus/issue/AII-1893/send-codex-through-openrouter-for-an-openrouter-account)).

A provider or auth mode change requires removing the stored key first. Delete the credential,
PATCH the profile, then store the key for its new destination. See [Stored key safety](key-safety.md).
The key references of the [adopted OpenRouter accounts](#adopt-the-openrouter-key) are the exception to key removal; detach any other account that points at one with `"credentialRef": null`.

## A/B test comparisons

Each A/B group includes cached input counts (`cacheReadTokens` and
`cacheCreationTokens`) and `byKind`, sorted by kind with `null` last.
Kinds are `plan`, `plan-study`, `plan-check`, `implement`, `post-push-fix`, `in-loop-review`,
`post-mortem`, `post-push:<reviewer id>` and `roll-up:<reviewer id>`.
A null kind means no valid string kind was stored. Each entry reports distinct
dispatch `jobs`, `calls`, `failedCalls`, `timedOutCalls`, input/cache/output
tokens, reported-only `costUsd`, every-call `listPriceCostUsd` and its
`listPriceMissingCalls` and `tierUnknownCalls` counters, `requests` (total
request-usage row count), and summed `durationMs`. Nullable measurements are
null when no call contributes a value; requests are null when no call has a
request-usage array, and an explicit empty array contributes zero. Wrong-type
metadata contributes null. A dispatch can contribute to multiple kinds, so
per-kind jobs need not sum to group jobs.
Group token, cache, reported-cost, list-price and estimate-counter totals are
summed from these sorted entries, preserving null when all entries are null.


A project may run the A/B test on `implementation`, `planning` and `review` at the same time; each
stage's toggle is independent. Row assignment and the `abTest` setting are described in
[A/B test toggle](stage-agent-configuration.md#ab-test-toggle). One counter per project gives
every new issue the next turn, stored as its `mix`; all stages under test read the same turn.
Each stage has its own number: its saved `stageEvery` entry, then the project number `every`,
then 2, so 2 is 50/50 and 10 is 90/10. `position` is the stage's place among the stages under
test, counting from 0 in `AB_TEST_STAGE_NAMES` order — implementation, planning, review (the
Agents tab lists planning first). With a stage's number 2, its row is the bit of `mix` at
`position`: one stage alternates every issue, and two stages that are both at 2 give all four
mixes. With a stage's number 3 to 10, it gets row 2 when
`(mix + position - Math.floor(mix / every)) % every === every - 1`, where `every` is that
stage's number: exactly one turn in each block of `every` turns. Without the subtraction, two
stages with different numbers can line up — with implementation at 2 and review at 10, each
row 2 review is on a row 2 build; the subtraction moves the place of row 2 by one in each
block so both cases occur, and the accepted effect is that two issues that follow each other
can both get row 2 at the edge of a block. When more than one stage is under test, use 2 or 10
for each stage: at 3 or 4 for two stages, row 1 in one stage often has row 2 in the other, so
the comparison is less clean, and with one stage at 2 and another at an odd number, row 2 stays
on one row of the other stage for many issues. A new number applies to new issues, with no deploy:
an issue gets the rows of all stages under test at its first run and keeps them, and a stage
put under test later gets its row at its own first run, with the number saved at that time.

`get_fleet_report` returns one `abTest` entry per stored project and stage under test
(`planning`, `implementation` or `review`). A project testing multiple stages has entries
with the same `projectKey` and different `stage` values. The entry shape does not change; the additional stage is another entry, and the
Reports page renders each as its own heading and pair of `first`/`second` rows. A group with two or more models renders one row for each model below its group row; the group row is the total.
The list-price fields (`listPriceCostUsd`, `listPriceMissingCalls` and
`tierUnknownCalls`) and `byKind` breakdown are served only through the
`get_fleet_report` and `get_issue_report_card` MCP tools for the control plane
(with `byKind` in fleet A/B groups). The Reports page at `/admin#reports`
does not render the list-price fields: the Control Plane orchestrator page owns
that display. The Reports page's cost columns show the reported `costUsd` plus
`estimatedCostUsd` (and the planning cohort's `avgCostUsd` does not change).

Every stage is measured with the same run-outcome columns: `issues`, `movedIssues`, `jobs`,
`oneShotPct`, `approvedJobs`, `approvedPct`, `avgPasses`, `avgDurationMs`, `stoppedJobs`,
`costUsd`, `estimatedCostUsd`, `listPriceCostUsd`, `listPriceMissingCalls`,
`tierUnknownCalls`, `tokensIn` and `tokensOut`.

The two rows of a group rarely have a cost on the same basis: a call often has a real
reported cost on one row and only an estimate on the other. Compare the open model's
`costUsd` against the frontier model's `listPriceCostUsd`, which estimates every call at
OpenRouter list price, reported or not, so both sides use one basis. A group's `costUsd` is complete
only when its `estimatedCostUsd` is `null` and both `listPriceMissingCalls` and
`tierUnknownCalls` are 0; a reported cost can arrive up to some minutes
after the call, so a non-null `estimatedCostUsd` means some costs are still estimates,
and a positive counter means some calls can have no cost and no estimate.
`listPriceMissingCalls` counts calls with no price row or no token totals, and
`tierUnknownCalls` counts calls that may reach a price tier whose per-request usage was
not recorded; neither contributes to `listPriceCostUsd`. `ModelPrices` reads the
optional tier on each price row from the Control Plane (`?tier=1`), and the estimate
applies it to each request. A Control Plane on an older release sends no tier, so
those rows use their base rates.

- An implementation entry counts the implementation jobs of the issues in each group.
- A review entry counts its issues' implementation and review-fix jobs carrying the review
  record for outcomes, with usage, tokens and cost only from review calls. Review has no job
  of its own: `stageJobs` and `stageAvgDurationMs` repeat `jobs` and `avgDurationMs`.
  The Reports page shows the implementation columns and explains the review usage and cost.
- A planning entry counts the downstream implementation and review-fix jobs of the issues in
  each group for the outcome columns, while `stageJobs`, `stageAvgDurationMs`, cost and token
  values come from the planning runs. The Reports page labels that distinction.

A group is selected only by its own stage's row, so the row an issue holds in the other stage
never decides which group it falls in. That other row can still affect the outcome figures: a
planning entry, for example, counts the downstream implementation jobs. The stages can have
different shares of row 2. With both stages at 2, or with one at 2 and the other at 10, both
rows of the other stage occur in each group, so one stage's row 2 is not always tested with the
other stage's row 2. Two stages that are both at 10 never have row 2 on the same issue, so each
row 2 is always compared with row 1 of the other stage. When more than
one stage is under test, use 2 or 10 for each stage: at 3 or 4 row 1 in one stage often has
row 2 in the other, and one stage at 2 with another at an odd number leaves row 2 on one row
of the other stage for many issues.

A run whose stored account or model differs from its row, or that fell back to row 1 with
`reason: "no-second-row"`, is counted in `movedIssues` and excluded from the comparison
figures. The plan check and the `review-check` reviewer deliberately use another model when
the stage's list carries an `otherRow` mark: their calls (`plan-check`,
`post-push:review-check`, `roll-up:review-check`) do not move an issue. A
`review-check` call's one account-fallback retry is an ordinary call on the stage's
own selection and still counts under the same kind. Per-run detail is in `get_issue_report_card`; the exact response shape and counting
rules are in [Monitor tools](mcp-server.md#monitor-tools-health-and-fleet). The manual live
procedure on TEST is the [live A/B test recipe](../integration-tests/recipes/model-ab-test-live-test-project.md).

## Roll back after OpenRouter

Complete these steps in order before deploying code from before OpenRouter support:

1. On each project, clear **A/B test: divide issues between row 1 and row 2 of the account list** and save. The checkbox is on the implementation, planning and review stages; clear it on every stage that has it to turn off the test for the project. Then, before rolling back to code that does not know this key, for every stored project config containing `stages.implementation.abTest` or `stages.planning.abTest`, remove that key entirely: in a maintenance script using the current code and the orchestrator database, call `clearProjectStageField(projectKey, stage, "abTest")` for each stage that has it (`"implementation"` or `"planning"`) from `src/agent-config-store.ts`. Verify with `getProjectStageConfig(projectKey)` that the key is absent. Unchecking saves `false`; neither `false` nor `null` removes the key. Older code rejects the unknown key during shape validation (see [A/B test toggle](stage-agent-configuration.md#ab-test-toggle)).
   Before reverting this change, remove `stages.review.abTest` and `stages.review.fallbackAccountProfileId` with `clearProjectStageField(projectKey, "review", "abTest")` and `clearProjectStageField(projectKey, "review", "fallbackAccountProfileId")`. Verify both keys are absent: earlier code rejects them during shape validation and refuses the whole project config.
   Also remove `stages.planning.fallbackAccountProfileId` before rolling back to code that supports that field only for implementation. Call `clearProjectStageField(projectKey, "planning", "fallbackAccountProfileId")`; it deletes the key (like `abTest`, not storing `null`), so verify with `getProjectStageConfig(projectKey)` that the key is absent.
2. Remove each OpenRouter account from the orchestrator stage defaults and from each project.
3. For each OpenRouter account, including disabled and archived accounts, remove its key with `DELETE /api/model-accounts/:id/credential`. Skip this step for the two [adopted OpenRouter accounts](#adopt-the-openrouter-key). Any other account that points at an adopted key reference answers 409 here; detach it with `"credentialRef": null` in step 4.
4. For each OpenRouter account, including disabled and archived accounts, use `PATCH /api/model-accounts/:id` to set a provider and auth mode the old code knows, with `status: "disabled"`:
   - For a `claude` profile: `{ "provider": "anthropic", "authMode": "anthropic-api-key", "status": "disabled" }`.
   - For a `codex` profile: `{ "provider": "openai", "authMode": "openai-api-key", "status": "disabled" }`.
   - For the two adopted accounts, add `"credentialRef": null` to the body. This detaches the stored key, which stays encrypted in the database. To undo this after you return to the current code, first PATCH `provider` and `authMode` back to `openrouter` and `openrouter-api-key`, then PATCH `credentialRef` back to `model-account:<profile-id>`.
5. Then deploy the old code.

Step 4 is necessary because a disabled OpenRouter profile still stops the old resolver: it validates every stored profile head, including disabled and archived accounts. Remove the key before changing its provider or auth mode because the stored key is bound to its destination. This procedure comes from code reading and was not run against the old code.
