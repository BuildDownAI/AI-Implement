---
target: orchestrator
auth: none
timeout_minutes: 15
---

# BuildDown GitHub comment triggers, KG checks, and account reconnects

Manual: requires an isolated testing orchestrator with `GITHUB_TOKEN_SOURCE=builddown`,
valid BuildDown OIDC credentials, no own-App ID/key, and forwarded GitHub events.
Use sandbox repositories and an operator authorized to reconnect the control-plane connection.

## Steps

1. Map an envelope-generation sandbox repository owned by the connected account A.
   As a collaborator with write access, post `/ai-implement check this feedback` on an open PR.
2. Confirm the comment receives the eyes reaction and the comment-gapfill queue contains
   the PR and instruction. It must not be ignored as `no_app_credentials`.
3. Open a PR changing `sources.yml` in the configured KG source repository.
   Confirm a KG dry-run is accepted and its guard check is reported on the PR.
4. Remove account A's project mappings, reconnect the control plane to sandbox account B,
   and add a project mapping owned by B. Do not restart the orchestrator or request A again.
5. Once five minutes have passed since the last successful installation identity lookup,
   rerun B's installation setup check. Confirm it reaches the control plane and recognizes B.
   Check that a dispatch for B obtains a token for B's installation.
6. Restore the connection and mappings, and close sandbox PRs.

## Asserts

- Both webhook rails work with empty own-App credentials.
- B's setup check and dispatch recover without a process restart or an A request.
- Requests for an uncovered owner continue to fail with installation-not-found;
  they must never receive B's installation token.

Automated regression coverage lives in `webhook.test.ts` and `github-app-auth.test.ts`.
