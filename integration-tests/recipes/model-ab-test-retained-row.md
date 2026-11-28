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
2. Add a usable entry 3. Make entry 2 unavailable (for example, use a Bedrock
   entry on local-docker), then prepare that issue's run. Inspect its immutable
   snapshot and request get_fleet_report for the project repository.
3. Restore entry 2 and prepare a later run of the same issue.
4. In isolated report fixtures, include first/chosen-1 and second/chosen-2 runs,
   a call with the selected model but another provider, and a matching control.
5. Include an unmoved second-row issue alongside the no-second-row issue, with
   different providers and models. Also inspect a group with only moved issues.

## Asserts

- Preparation remains ready through the usual resolution path; the fallback
  snapshot retains row second, reason no-second-row, and chosen 0.
- The issue remains only in group second across runs, counts as moved, and all
  its jobs and implementation calls are excluded from comparison figures.
- Both wrong-entry fixtures and the provider mismatch count as moved within
  their assigned groups; the matching control contributes normally.
- The checkbox hint starts with “When set” whether checked or clear.
- Group provider and model labels come only from unmoved issues, excluding all
  runs of each moved issue. A group with only moved issues has null labels.
- Fleet report response keys remain unchanged.
