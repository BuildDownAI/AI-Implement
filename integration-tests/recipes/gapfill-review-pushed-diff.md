---
target: orchestrator
auth: none
timeout_minutes: 20
---

# Gap-fill reviews the pushed fix against the PR base

Manual check using a sandbox PR with a mapped issue and at least two post-push review iterations.

## Steps

1. Dispatch a review-fix or comment gap-fill for the existing PR without a base-branch override.
2. Arrange for the first post-push review to find a blocking issue that the fix pass can repair.
3. Let the fix pass push and inspect the next review's GitHub compare request and supplied diff.

## Asserts

- The compare base is the PR metadata's base branch; the head is the exact commit pushed by the fix pass.
- The comparison includes the PR changes and fix, even though the checked-out branch now points to that pushed commit.
- Approval still requires the current PR head to match the reviewed pushed commit.
- A failed or missing base-branch lookup stops review without approval.
