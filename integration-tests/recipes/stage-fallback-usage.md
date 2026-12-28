---
target: orchestrator
auth: admin
timeout_minutes: 15
---

# Stage fallback model usage (AII-2145)

Manual: requires an A/B implementation project with a configured stage fallback model and a managed dispatch that switches to it after primary-model overload, using the same account. For two A/B rows on one named account, see [shared-account-ab-fallback.md](shared-account-ab-fallback.md).

## Steps

1. Record the dispatch's frozen implementation selection, fallback model, account profile and assigned A/B row.
2. Let the runner report a successful implementation call on that fallback model with tokens and cost.
3. Inspect the dispatch's stored invocation attribution and the fleet report for the repository and dispatch window.

## Asserts

- The call is stored under the fallback model with verified attribution, no mismatches, the original account profile, and its reported tokens and cost.
- The issue contributes one moved issue in its assigned A/B group; its jobs and calls are excluded from that group's comparison figures.
- A managed call claiming an unrelated model or another profile/provider is rejected rather than accepted as stage fallback usage.
