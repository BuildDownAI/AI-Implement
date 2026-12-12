---
target: orchestrator
auth: admin
timeout_minutes: 5
---

# Model settings editor deferral (PR #2064)

## Steps

1. Sign in and open `/admin#models` with the browser Network panel open.
2. Verify the page shows a model settings notice linking to AII-2382's second child, with no Settings map textarea or model settings Save button.
3. Refresh the page and navigate away and back. Verify no request to `/api/tools/get_model_settings` or `/api/tools/set_model_settings` occurs.
4. Verify stage defaults, account profiles and per-project providers still load.
5. Repeat with a user granted access to Models & providers.

## Asserts

The obsolete editor is absent for both roles, no model-settings tool request is sent, and the other page features remain available. Backend-scoped settings remain accessible through the tools; this check makes no settings changes.
