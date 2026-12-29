# ChatGPT plan sign-in

`src/chatgpt-plan-login.ts` signs an operator in with ChatGPT and saves a ChatGPT plan record (`ChatGptPlanRecordV1`, `src/chatgpt-plan-token.ts`). The local refresher reads that record, and the hosted import command uploads it.

## When to use it

Use it to connect your own ChatGPT plan to the `codex-subscription` mode. It follows [OpenAI's sign-in for open-source apps](https://developers.openai.com/siwc/token-sharing-open-source/sign-in).

**Scope limit ([ADR 041](adr/041-codex-uses-chatgpt-plan-tokens-from-one-refresher.md)).** This is for personal and self-hosted use of your own plan. Do not use it to pool, share, or resell plan access.

## Before you start: a team or business plan

A team or business ChatGPT plan needs an admin step first. A global admin sets Global Admin Console → External access → All Open Source Software (OSS) → Use ChatGPT plan to Allowed.

Until that is done, OpenAI refuses the sign-in with:

> Your organization restricts access to this open-source app. Ask your admin to review Global Admin Console → External access → All Open Source Software (OSS) → Use ChatGPT plan.

Only a global admin of the ChatGPT organization can change the setting, and a workspace owner is not always a global admin. OpenAI's help page, [Using your ChatGPT plan in other apps and sites](https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites), names the same setting as **Tenant settings > External access**; the refusal text above calls it **Global Admin Console → External access**. The orchestrator cannot read or change this setting.

The helper prints this sentence after `sign-in failed: <code>` and after the 10-minute timeout, because it is not known which of the two the refusal causes.

## The 127.0.0.1 rule

OpenAI redirects the browser to `http://127.0.0.1:<port>/auth/callback` (default port 1455). The browser and the command must run on the same machine, so a remote orchestrator cannot receive the callback. Sign in on a laptop, then import the record. The command prints the authorize URL as well as opening it, in case no browser opens. It gives up after 10 minutes. `--port <n>` changes the port; the same value is used for the authorize and token calls.

## Commands

```bash
npm run build
node dist/chatgpt-plan-login.js login  --record ~/.ai-implement/chatgpt-plan/credentials.json
node dist/chatgpt-plan-login.js status --record ~/.ai-implement/chatgpt-plan/credentials.json
node dist/chatgpt-plan-login.js logout --record ~/.ai-implement/chatgpt-plan/credentials.json
```

| Command | Effect |
|---|---|
| `login` | Signs in and writes the record. The first run registers a client (`dynamic_agent_client`, `agent_name_hint=AI-Implement`); later runs reauthorize with the saved `clientId` and `login_hint`. |
| `status` | Prints email, subject, the first 10 characters of the client id, host id, scopes, and seconds left. Never a token. A signed-out record prints `signed out`. |
| `logout` | Revokes the refresh token, then removes `accessToken`, `refreshToken`, and `idToken`. Everything else stays, including `clientId` and `extAgentHostId`. If revocation is not confirmed the tokens are still removed, and you can disconnect the app in ChatGPT settings. |

`connect --orchestrator https://<host> --record <path>` runs `login`, then uploads the record with a single-use pairing code that an admin mints on Models & providers (AII-1501; see [model-account-operations.md](model-account-operations.md#2b-or-connect-with-a-pairing-code-aii-1501)). The Models & providers page shows the `connect` command as `npx --yes https://<host>/downloads/chatgpt-plan-login-<hash>.tgz connect --orchestrator https://<host> --record <path>`, which needs only Node on the computer: no checkout of this repository and no `npm run build`. `npx` installs the helper package that the orchestrator serves at `GET /downloads/<fileName>`. The `login`, `status` and `logout` commands above still run from a checkout. The code is read from the terminal without echo and travels only in the `Authorization` header. After a 2xx answer the laptop's `accessToken`, `refreshToken` and `idToken` are removed **without revocation**, because revoking would also kill the orchestrator's copy and a refreshed laptop copy would make the orchestrator see a reused refresh token (`reauth_required`). `clientId`, `extAgentHostId` and `host-id` are kept, so the next `login` reauthorizes the existing client; that login still sends the laptop's `host-id`, as after a manual import. A failed or unanswered upload keeps the tokens so you can retry with a new code.

`login` writes nothing unless every check passes: `state`, issued client id, token exchange, ID token signature (RS256, against the JWKS from OpenAI's OpenID configuration), `iss`, `aud`, `exp`, `nonce`, the same `sub` as the saved record, and the `chatgpt.tokens.use.direct` scope.

## Where the record lives

Recommended: `~/.ai-implement/chatgpt-plan/credentials.json`, mode `0600`, written atomically (temp file, then rename). Next to it, `host-id` holds `urn:uuid:<uuidv4>`, created with mode `0600` on first use and reused after. It is random, never derived from an email or user id.

A signed-out record has no tokens, so it does not pass `parseChatGptPlanRecord`. Consumers must treat it as "needs login".

No token appears in argv, stdout, stderr, or an error message. The authorize URL carries no ID token hint, so the printed URL is the same one the browser opener receives and works when pasted by hand.

The loopback listener ignores requests to the callback path that carry a foreign `state` or neither `code` nor `error`, and keeps waiting until the 10-minute timeout.

## Hosted session key

The orchestrator stores hosted plan records encrypted. The key is derived (HKDF-SHA256, fixed label) from `RUNNER_TOKEN_SECRET`, which every hosted deployment already sets, and it stays in orchestrator memory. No other setup is needed and no new variable exists.

Rotating `RUNNER_TOKEN_SECRET` makes every stored sign-in unreadable: the refresher answers `reauth_required` for each account and schedules nothing. Sign in and import again after a rotation. While the secret is unset, the refresher answers `transient` and retries every 2 minutes.
