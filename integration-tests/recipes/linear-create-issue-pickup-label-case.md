---
target: orchestrator
auth: none
timeout_minutes: 15
---

# create_issue refuses a wrong-case pickup label (AII-2583)

Manual: requires an operator's Linear access, admin access to the orchestrator, and a disposable Linear sandbox team mapped as a project.

## Steps

1. Record the configured pickup label from `/admin#settings`. In the sandbox, make sure no label with that exact name is usable by the team, and create a team or workspace label that differs from it only in case.
2. Call `create_issue` for the sandbox project with a fresh `Idempotency-Key`.
3. Rename the label to exactly the configured pickup label.
4. Repeat the call with the key from step 2, then with a new key.
5. Wait for the next poll, then clean up the issue and the label and restore the setting and any label you moved aside.

## Asserts

- Step 2 answers `isError: true` with `structuredContent` `{ "refused": { "status": 409, "error": "pickup-label-case-mismatch" } }`, the text names both labels, and Linear holds no new issue.
- In step 4 the old key repeats the refusal. The new key answers `{ identifier, url }`.
- The issue carries the label with the exact configured name, and the poll picks it up.
