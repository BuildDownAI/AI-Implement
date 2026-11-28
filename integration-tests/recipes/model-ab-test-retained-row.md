---
target: orchestrator
auth: admin session
timeout_minutes: 5
---

# Retained A/B row and moved issues (AII-2136)

Manual: use a disposable project and issues with fake runner transports.

## Steps

1. Enable the project's A/B test with two distinct implementation account entries.
   Admit issues until ModelAbTest assigns one to row second.
2. Make entry 2 unavailable, then prepare that issue's run. Inspect its immutable
   snapshot and request get_fleet_report for the project repository.
3. Restore entry 2 and prepare a later run of the same issue.
4. In isolated report fixtures, include first/chosen-1 and second/chosen-2 runs,
   a call with the selected model but another provider, and a matching control.

## Asserts

- Preparation remains ready through the usual resolution path; the fallback
  snapshot retains row second, reason no-second-row, and chosen 0.
- The issue remains only in group second across runs, counts as moved, and all
  its jobs and implementation calls are excluded from comparison figures.
- Both wrong-entry fixtures and the provider mismatch count as moved within
  their assigned groups; the matching control contributes normally.
- The checkbox hint starts with “When set” whether checked or clear.
- Fleet report response keys remain unchanged.
