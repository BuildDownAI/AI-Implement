---
target: orchestrator
auth: admin
timeout_minutes: 10
---

# An invalid Stardog endpoint fails at once (AII-2618)

Use an isolated testing orchestrator on the Stardog image (`/app/kg/.base-only`), with its own Stardog values and a disposable database. The example endpoint below carries no real credential; replace it only with another invalid value, never a real user or password.

## Steps

1. Set the `KG_STARDOG_ENDPOINT` secret to `http://user:secret@stardog.invalid`, keep `KG_STARDOG_USER` and `KG_STARDOG_PASSWORD` set, save a database and a namespace, and clear the stored Stardog Run token. Restart the orchestrator.
2. Open `/admin#setup` (or run `node /app/dist/check-setup.js`) and confirm `kg.remote-store` is `fail` at once, with detail `KG_STARDOG_ENDPOINT is not valid: …` and the fix naming an `https://` address with no credentials. The detail names no part of the URL.
3. Call MCP `set_kg_graph_source` with `{ "source": "stardog_run" }` as an admin. Confirm it answers `{ "switched": false, "error": "Stardog Run endpoint must be an HTTPS URL without userinfo" }` within a few seconds, not after the 6-minute retry budget.
4. Read the `kg_graph_source` row and the stored source; confirm neither changed, and that the sidecar did not restart.
5. Confirm the KG refresh lock is free: trigger a refresh or a second switch and confirm neither answers `refresh-in-flight` or `switch-in-flight`.
6. Repeat with `KG_STARDOG_ENDPOINT=not-a-url` and confirm both the check and the tool answer at once, still naming no part of the value.
7. Restore the testing orchestrator's `KG_STARDOG_ENDPOINT`, user, password and token, then restart it.

## Asserts

- The setup check and `set_kg_graph_source` both report an invalid password-mode endpoint at once, with fixed text that names no part of the URL.
- The tool makes one `countTriples` attempt, saves no source, restarts no sidecar and releases the KG refresh lock.
- A valid `https://` endpoint with no credentials still passes the check and still switches.
