---
target: orchestrator
auth: none
timeout_minutes: 5
---

# Setup-check JSON with either Linear source (AII-2146)

Manual: use shell access to an isolated testing orchestrator with valid tracker credentials. Never print credentials or token responses.

## Steps

1. With own-app `LINEAR_CLIENT_ID` and `LINEAR_CLIENT_SECRET` configured and `LINEAR_TOKEN_SOURCE` unset, run `node dist/check-setup.js --json > /tmp/setup-check.json 2> /tmp/setup-check.err`. Core failures may give exit status 1.
2. Parse the entire stdout file as one JSON document: `node -e 'const fs = require("node:fs"); const result = JSON.parse(fs.readFileSync("/tmp/setup-check.json", "utf8")); if (!Array.isArray(result.results)) process.exit(1)'`.
3. Repeat with `LINEAR_TOKEN_SOURCE=builddown` and valid `BUILDDOWN_OIDC_ISSUER`, `BUILDDOWN_OIDC_CLIENT_ID`, and `BUILDDOWN_OIDC_CLIENT_SECRET` for a connected sandbox workspace.
4. Confirm the token-source message appears only in stderr in each run, and neither output contains credentials or tokens.
5. On the testing orchestrator using BuildDown, process one sandbox Linear issue and confirm its successful run in job history.

## Asserts

- Both sources preserve a single parseable JSON document on stdout.
- Source diagnostics go to stderr without exposing secrets.
- The sandbox issue uses the control-plane Linear connection successfully.
