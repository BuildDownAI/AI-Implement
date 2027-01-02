---
target: orchestrator
auth: admin
timeout_minutes: 40
---

# Remote store start warning (AII-2644)

Manual check on an **isolated** testing orchestrator whose remote store you control — never the
shared `builddown-dev` endpoint. It has two parts, because one normal endpoint stop cannot prove
both behaviours:

- **Part 1 — normal wake-up.** A stopped endpoint answers after about two minutes, so a single
  stop produces the two-minute message and nothing else.
- **Part 2 — prolonged outage.** The endpoint normally starts in about two minutes, so calls
  would succeed again before five minutes pass and end the series. To reach the warning, hold the
  store down with the controlled fault below, call at intervals below the series limit, then
  remove the fault.

Use a Stardog server you run yourself (a Stardog container) for Part 2, because only a process you
control can be paused while its TCP port stays open. Point the orchestrator at it in password mode
with `KG_STARDOG_ENDPOINT`, `KG_STARDOG_USER` and `KG_STARDOG_PASSWORD` (all three nonempty). The
`tools/list` side of the sidecar never touches the store, so it keeps answering throughout.

## Part 1 — normal wake-up answers the two-minute message

1. Let the isolated endpoint go inactive (its normal idle stop), then call one KG tool
   (`kg_search`) through `/mcp` while it is starting. The call stops at the 10 s request limit and
   answers exactly `The knowledge graph store is starting. Try again in two minutes.`
2. Call `list_orchestrator_warnings`. It must contain no `kg.unavailable` warning: one time limit
   is below `STORE_START_LIMIT_MS`.
3. Wait for the endpoint to start and call the same tool again. It succeeds, and `get_kg_status`
   shows `kgUnavailable: false` and `lastError: null`.

If the isolated endpoint answers the first call with a connection error instead of hanging, it is
not exercising this branch (that is a different failure path); use an endpoint whose first request
hangs while it starts, as the measured Stardog Run endpoint does.

## Part 2 — sustained outage records the warning

The fault must keep store calls timing out for **at least five minutes** while `tools/list`
remains available. Pausing the Stardog process with `SIGSTOP` does this: the kernel keeps the
listening socket open, so the sidecar's connection succeeds, but the frozen JVM never answers and
each `callKgTool` stops at the 10 s limit.

```bash
# STARDOG_CONTAINER is the isolated Stardog container you control.
# Discover and signal the process in the *same* PID namespace: `docker top` reports a host PID,
# while `docker exec ... kill` reads its argument in the container's namespace, so mixing the two
# signals nothing (or the wrong process) under Docker's default PID isolation. Finding the JVM
# through /proc keeps the whole pause/resume/cleanup path inside the container and needs no
# `pgrep` in the image.
STARDOG_PID=$(docker exec "$STARDOG_CONTAINER" sh -c '
  for p in /proc/[0-9]*; do
    cmd=$(tr "\0" " " < "$p/cmdline" 2>/dev/null) || continue
    case "$cmd" in
      *com.complexible.stardog.Stardog*) printf "%s\n" "${p##*/}"; break ;;
    esac
  done
')
test -n "$STARDOG_PID" || { echo "no Stardog process found"; exit 1; }
docker exec "$STARDOG_CONTAINER" sh -c 'kill -STOP "$1"' _ "$STARDOG_PID"
```

1. With the process paused, call a KG tool. Note the UTC time at which the call answers — this is
   the series' first time limit, `T`. The answer is the two-minute message.
2. Call a KG tool every **90 seconds** (any interval below `STORE_START_LIMIT_MS`; a gap longer
   than five minutes starts a new series). Each answer is the two-minute message.
3. Before `T` + 5 minutes, `list_orchestrator_warnings` contains no `kg.unavailable`.
4. Make one more call at or after `T` + 5 minutes. It still answers the two-minute message, and
   `list_orchestrator_warnings` now contains `kg.unavailable`.
5. Call `get_kg_status`. `kgUnavailable` is `true`; `sidecar.reachable` and `sidecar.toolsListed`
   are `true` (the sidecar and its `tools/list` stayed up); `lastError` reads
   `The knowledge graph store has not answered since <ISO 8601 time of T>`.
6. Call `list_orchestrator_warnings` again after at least one poll cycle (60 s). The warning is
   still there: the list-only recovery probe keeps the recorded store error.
7. **Remove the fault**, resume the process, and call the KG tool again:

   ```bash
   # Same namespace as the STOP above: the PID came from inside the container.
   docker exec "$STARDOG_CONTAINER" sh -c 'kill -CONT "$1"' _ "$STARDOG_PID"
   ```

   The call succeeds; `get_kg_status` shows `kgUnavailable: false` and `lastError: null`.
8. Pause the process once more, make **one** KG call (two-minute message), and resume it. That
   single time limit must record no error — the series restarted after the good result.

## Cleanup

Run this even if the check fails; the fault must never outlive the check.

```bash
# Self-contained and idempotent: re-discovers the PID inside the container (the shell that ran the
# pause may be gone) and sends CONT, which is harmless when the process is already running.
docker exec "$STARDOG_CONTAINER" sh -c '
  for p in /proc/[0-9]*; do
    cmd=$(tr "\0" " " < "$p/cmdline" 2>/dev/null) || continue
    case "$cmd" in
      *com.complexible.stardog.Stardog*) kill -CONT "${p##*/}" 2>/dev/null || true ;;
    esac
  done
'
```

If you used the firewall alternative below instead of `SIGSTOP`, delete the rule. Then confirm the
store answers a real query (`kg_search` returns results), and leave the isolated orchestrator and
endpoint in their normal state.

### Alternative fault for an endpoint you cannot pause

If the isolated endpoint is managed, drop the store traffic instead of pausing a process, with
root, on one side of the path (adjust the chain and interface for your topology):

```bash
# On the Stardog host: drop packets arriving from the orchestrator.
iptables -I INPUT -s "$ORCHESTRATOR_IP" -j DROP
# cleanup
iptables -D INPUT -s "$ORCHESTRATOR_IP" -j DROP

# Or on the host that runs the orchestrator: drop packets leaving for the store.
STARDOG_IP=$(getent hosts "$STARDOG_HOST" | awk 'NR==1 {print $1}')
iptables -I OUTPUT -d "$STARDOG_IP" -j DROP
# cleanup
iptables -D OUTPUT -d "$STARDOG_IP" -j DROP
```

`DROP` (not `REJECT`) is required: it makes the call hang to the 10 s limit, where `REJECT` would
return a connection error and end the series. As with `SIGSTOP`, confirm `tools/list` still
answers (`get_kg_status` shows `sidecar.reachable: true`) and remove the rule in cleanup.

## Asserts

- Every time limit answers the two-minute message, including after the error is recorded.
- No warning appears before the series reaches five minutes.
- Time limits spanning five minutes record `kg.unavailable`, and a successful tool call clears it.
- The warning survives the list-only recovery probe each poll cycle.
- A single time limit after recovery records no error.
- Each time limit sends no extra store request and starts no re-probe.
- The controlled fault is removed and the store answers again at the end.

Automated coverage: `src/__tests__/kg-provider.test.ts` (`describe("remote store")`) drives the
series with a faked `Date` only, so it needs no waiting and no real endpoint: the two-minute
answer, the five-minute recording, the below-limit and far-apart no-error cases, the reset on any
other result, the keep across a list-only probe, and the clear on a good result. This live recipe
is the external check for the same behaviour; it is not part of `npm test`.
