# KG sidecar and the `/mcp` endpoint

The orchestrator bundles a Python knowledge-graph sidecar that serves `kg_*` tools, and exposes them to MCP clients through an OAuth-authenticated proxy at `/mcp`. This covers the deploy shape, how the image is built, the OAuth flow, and the ways a deploy can ship without a working sidecar.

Reference for `docker-entrypoint.sh`, the KG stages of `Dockerfile`, `src/mcp.ts`, `src/mcp-oauth.ts`, and `src/deploy.ts`. `CLAUDE.md` carries the summary and points here.

This document is the orchestrator's half. For the graph's full lifecycle — the ingest stack in the KG repository, the committed snapshot format, and what it means that the orchestrator and the KG are one deployable unit — see [kg-architecture.md](kg-architecture.md).

## Deploy shape

The sidecar runs **inside the orchestrator container on loopback** — no separate service, no public port, no second Fly app. `KgSidecar.start()` starts it on `127.0.0.1:8765`, waits for readiness, and sets `KG_SIDECAR_URL` before `loadConfig()` reads it. Each call first deletes any existing value, so an operator-supplied URL is ignored.

Startup has two entry points, tried in order: `kg/start.sh` (preferred — the vendor script knows its own arguments, and is generated at build time) or a bare `kg/server.py` with a pre-built `.venv`. Neither present means no sidecar.

Readiness is polled for up to 30 seconds. **Any HTTP response counts as ready**, including 4xx and 5xx — the check is whether the server accepts connections, not whether it answers correctly. The poll also bails early if the sidecar process has already exited, rather than waiting out the full timeout.

**Sidecar failure is non-fatal at every stage.** A missing entry point, a crash, or a readiness timeout all leave `KG_SIDECAR_URL` unset and let the orchestrator boot normally; `/mcp` still serves, without the `kg_*` tools, and every other route is unaffected.

For local development, `npm run dev` on a laptop serves `/mcp` without the `kg_*` tools because the default KG directory, `/app/kg`, has no startup entry point. To test the sidecar locally, run a locally built orchestrator image containing the KG source, using the build credentials described under [Building the image](#building-the-image). `/mcp` still requires its OAuth configuration.

## What `/mcp` tells you, and what it hides

The endpoint needs `OAUTH_REDIRECT_BASE_URL`; `KG_SIDECAR_URL` only adds the `kg_*` tools. The two are not equally visible from outside, because the auth gate sits between their checks.

- **`OAUTH_REDIRECT_BASE_URL` unset** — `/mcp` answers **503** to every caller.
- **`KG_SIDECAR_URL` unset** — `/mcp` answers **401** to an unauthenticated caller. An authenticated `tools/list` answers **200**, listing every non-`kg_*` tool the caller's role allows; the `kg_*` tools are left out. A `kg_*` call from a stale list is not a 503 either: it answers 200 with a tool result `isError: true` and the text `no memory provider is configured` (`src/restate/tools.ts`). To serve them, run an image containing the KG source and ensure the sidecar reaches readiness at startup.

**So an unauthenticated probe of `/mcp` cannot distinguish a sidecar-less release from a healthy one — both answer 401.** Neither can the OAuth routes: `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server` and `/mcp/*` (`routeMcpOAuth`, `src/mcp-oauth.ts`) gate on `OAUTH_REDIRECT_BASE_URL` alone, so a client can sign in and reach the non-`kg_*` tools on a sidecar-less image. They used to 503 without a sidecar too — a leftover from when `/mcp` was only a sidecar proxy — which locked every client out of those tools. The public signal is the health check **`GET /`**: `sidecar.reachable: true` with `toolsListed: true` means the boot-time probe passed, and `sidecar.checkedAt: null` means no sidecar was ever probed — a sidecar-less release.

Inside the orchestrator process, `KgSidecar.start()` sets `KG_SIDECAR_URL` only after the sidecar answers its readiness check, so an absent value is the sidecar-less signal. That is what `loadConfig()` reads at boot.

## Building the image

### Base image

`node:24-slim` (Debian bookworm), not Alpine. fastembed and onnxruntime ship pre-built glibc wheels, and Alpine's musl libc makes those fail to install without a full from-source build. Slim costs roughly 30 MB and makes the sidecar viable without cross-compilation.

### Acquiring the KG source

The customer knowledge-graph repository is private; the base code repository is public. A **BuildKit build secret** mounts a GitHub token for exactly one `RUN` layer to clone the customer repository; the token is never written to `ARG`, `ENV`, or image history.

Set `KG_SOURCE_REPO` to a GitHub `owner/repo` value to bundle a graph — for example
`Answer9-llc/knowledge-graph-answer9-app` for a project-specific graph. An unset value bakes base `kg_query`, `kg_ingest`, and `requirements.txt` with a `.base-only` marker and no customer data, ready for a remote store once credentials are configured. `KG_SOURCE_REPO` is
deliberately a repo identifier, not a URL: `src/deploy.ts` validates it before minting a
repo-scoped installation token, and the Dockerfile validates the same build arg before
constructing the clone URL.

**Where that token comes from is an operational prerequisite, not a detail.** A self-deploy mints it from the GitHub App installation, scoped to the configured knowledge-graph repository alone with `contents: read` — which only works if that repository is part of the installation. The installation grants selected repositories rather than the whole organisation, so it has to be added deliberately. Without it the mint fails with a 422 naming an inaccessible repository, before any build starts; the deploy reports a failure rather than shipping a sidecar-less image, which is the one good thing about failing this early. A manual deploy sidesteps the question entirely by passing an operator's own token.

That requirement is a consequence of automating the deploy, and it is worth understanding rather than working around. The operator script that preceded self-deploy cloned the repository with `gh auth token` — a *human's* credential, which reached the repository because that human could. An orchestrator has no human behind it; its only GitHub identity is the App installation, so access that used to be ambient has to be granted explicitly. The gap was always there, and borrowing a person's credentials merely hid it.

**Changing this is a deliberate decision, not a configuration tweak.** Two alternatives exist, and both cost something the current shape does not:

- **A read-only deploy key** on the knowledge-graph repository. The narrowest option — nothing else gains access — but it adds a secret to store and rotate, needs one per fork, and the clone would have to move from HTTPS to SSH.
- **A personal access token.** Works immediately and widens nothing at the installation, but reintroduces a person-shaped credential that leaves when they do, which is the property automating the script was meant to remove.

The App installation was chosen because it adds no new secret and keeps the per-deploy token scoped to a single repository. Its cost is that installation-*wide* tokens — the dependency-token vending path mints one — now reach the knowledge-graph repository too. That is bounded: the setting defaults to off per project (a base-mode KG refresh always gets the token, with no setting), and a per-project repository list is already planned to replace the all-or-nothing scope. Revisit this if that plan changes.

The mount is declared `required=false`, so a customer build with no secret still succeeds — it logs `[kg] sidecar-less build` and produces a working orchestrator whose `/mcp` serves without the `kg_*` tools. That fail-soft behaviour is deliberate, and it is also the trap described below.

### The four build stages

1. **Assemble** — copies `kg_query`, `kg_ingest`, and `requirements.txt` from the public base archive. Authenticated customer builds add only `snapshot` and `sources.yml` from the customer clone, with no `.base-only` marker. Customer builds with an absent or empty token copy no KG inputs. When `kg_query` is present, the build generates `start.sh` with the runtime environment baked in.
2. **Dependency install** — creates `/app/kg/.venv` from `requirements.txt`. Absent requirements means no venv, and everything downstream skips.
3. **Model bake** — warms the fastembed model `BAAI/bge-small-en-v1.5` into `FASTEMBED_CACHE_PATH=/app/kg/.fastembed-cache` so the running sidecar never fetches it at query time. **Soft failure** — logs `[kg] WARNING: EMBEDDINGS BUILD FAILED`, writes `kg/.embeddings-failed`, and continues lexical-only.
4. **Materialize and embed** — `kg_ingest.materialize --no-embed` produces `out/graph.trig`, then a second full pass adds semantic vectors. The graph pass is a **hard failure**: it is the one step not wrapped in a fallback, so a broken graph fails the build. The embed pass is **soft**: it writes `kg/.embeddings-failed` and falls back to lexical-only search.

When `docker-entrypoint.sh` detects `kg/.embeddings-failed` at boot (or finds `out/embeddings.npz` absent as a belt-and-suspenders fallback for images built without the marker) it exports `KG_EMBEDDINGS_DEGRADED=1`, logs a warning, and the orchestrator surfaces this in two places: `GET /` returns `{"kgDegraded": true}` in the health payload, and deploy notifications include a warning line so the degraded state is visible immediately after a deploy. Liveness is reported separately: after the sidecar is ready the orchestrator probes it (`tools/list` + one `kg_neighbors`) and every health read carries `kgUnavailable` plus a `sidecar` record (`reachable`, `toolsListed`, `lastError`, `checkedAt`) beside `kgDegraded` — see [deployment.md](deployment.md#kg-sidecar-health) (AII-648, AII-650).

`start.sh` exports the same `FASTEMBED_CACHE_PATH`, so the running sidecar reads the baked cache rather than downloading on first query. `kg_hybrid_search` therefore returns results immediately on boot with no separate data-load step.

### The graph is built from committed data, at build time

The public base archive supplies `kg_query` (the server), `kg_ingest` (the transformer), and `requirements.txt`. The customer clone supplies only `snapshot` (the source data) and `sources.yml`. Customer code and dependencies are not copied into the image.

**There is no runtime ingestion.** Nothing crawls, refreshes, or re-materializes while the orchestrator runs. The graph's freshness is a product of two separate things: when the snapshot was last committed to the KG repository, and when this image was last built. A perfectly healthy sidecar can serve a months-old view of the world, and nothing in its responses indicates the age of what it is serving. The clone is `--depth 1`, so the image does not carry the history that would let you check.

Updating the graph therefore means updating the snapshot upstream **and** rebuilding the orchestrator image. A redeploy alone changes nothing about graph content.

The container runs as the unprivileged `node` user.

## Serving from a remote store

Base refresh publication runs on the orchestrator in `KgRefresh`: upload package,
import it, verify the count, then record the baseline. Clean runs and accepted
holds use the same saved steps. The runner never receives the Stardog token.
Import replaces the old graph first: a failed import leaves no good graph until
a new import passes; the previous baseline remains unchanged.

The import has two paths. **Token mode** imports through the stored
`kg_stardog_run_platform` (default `https://app.stardog.run`, distinct from the
console), waits for the replayable SSE terminal event, and verifies the alias
triple count. **Password mode** loads the package straight into the database
with the Graph Store protocol: one `CLEAR SILENT ALL` update, then one `PUT` per
distinct graph (entries that share a graph travel in one request), with no
platform request and no event wait, and verifies with
the dataset `tag:stardog:api:context:all`. See
[kg-architecture](kg-architecture.md) § The two Stardog import paths.


The KG page (`/admin#kg-pipelines`) is the home of the Stardog values; the image
decides the graph source. The sidecar code comes from the public base KG repo; no
customer KG repo is needed.

| Variable | Purpose |
| -- | -- |
| `KG_BACKEND` | Passed to the sidecar child as `stardog_run` on this image; it does not select the source. |
| `KG_STARDOG_RUN_TOKEN` | Access token, passed to the sidecar without logging it. |
| `KG_STARDOG_DB` | Database name. |
| `KG_STARDOG_RUN_ENDPOINT` | SPARQL endpoint URL. |
| `KG_STARDOG_DATASET` | Token mode only: fallback dataset sent as `default-graph-uri`, used only when no graph name is stored. A stored graph name derives the dataset. In password mode the dataset is `tag:stardog:api:context:all`. |
| `KG_STARDOG_RUN_CONSOLE` | Endpoint console URL. |
| `KG_NAMESPACE` | Graph IRI namespace; a nonempty value takes precedence over `sources.yml`, including for the boot probe. |
| `KG_STARDOG_ENDPOINT` | Password mode: the query address, an `https:` URL. |
| `KG_STARDOG_USER` | Password mode: a Stardog user. |
| `KG_STARDOG_PASSWORD` | Password mode: that user's password. |

**Password mode** is on when `KG_STARDOG_ENDPOINT`, `KG_STARDOG_USER` and
`KG_STARDOG_PASSWORD` are all nonempty after a trim; otherwise the token path
applies. The three are read at each call, never stored, and have no admin field.
In password mode the orchestrator sends HTTP basic authentication to
`<KG_STARDOG_ENDPOINT>/<database>/query`, makes no console call, does not use the
access token to sign in, and uses the dataset `tag:stardog:api:context:all`,
whatever the graph name. The database is still the `kg_stardog_db` row. The kit
import needs a person's API token, so password mode loads the package directly
instead: one `CLEAR SILENT ALL`, then one `PUT` per distinct graph to
`<KG_STARDOG_ENDPOINT>/<database>?graph=<graph>` — entries that share a graph
travel in one request, because a `PUT` replaces the whole graph — with
`data/cards.nt` loaded into `tag:builddown:kg:cards`. The database must hold this package only, because
the clear removes everything in it. The sidecar start, source switch and graph
count checks described below accept either a stored token or password mode.

`src/kg-graph-source.ts` holds the stored values the sidecar reads at start. The
environment above, except the three password-mode variables, seeds them at first
boot only. From then on, change the
database, endpoint, console, import-host and token values on the KG page. The graph
source itself is the image, not a page setting; see
[kg-architecture.md](kg-architecture.md#graph-source-types). The non-secret Stardog
rows are
`kg_stardog_db`, `kg_stardog_run_endpoint`, `kg_stardog_run_console`,
`kg_stardog_run_platform`, `kg_namespace` and `kg_graph_name`. The import
platform defaults to `https://app.stardog.run`, distinct from the console host;
an empty `kg_stardog_run_console` uses `https://console.stardog.run`. There is no
import-host environment variable; the row default is enough.

The page's **Graph source** card sets the namespace and graph name, plus one
row seeded once by `KG_GRAPH_LABEL`: `kg_graph_label` (free text, at most 200
characters). Namespace and graph name use the shared `kg_namespace` and
`kg_graph_name` rows;
`KG_NAMESPACE` seeds `kg_namespace` at first boot, and in token mode a stored
graph name derives the Stardog dataset. The sidecar reads Namespace and Graph name when it
starts. Select the graph source again, or restart the orchestrator, to apply a
change to them.

In password mode with a stored database, an empty or missing row gets a default
from the database name: the graph name is the database name, and the namespace is
`https://kg.builddown.ai/<database>/`. A stored row wins. A database name that
does not pass the graph name rule gives no default graph name. The default is
applied when the value is read and is not written to the `settings` table; the
KG page shows it, so a Save on the page stores it. A stored default does not
follow a later change of the database name: clear both fields and save to get the
new defaults. Token mode, or an empty database, has no default.

A change to the Graph label applies when the next refresh builds its envelope, with
no orchestrator restart.
An existing label row, including an empty row, always wins over the
`KG_GRAPH_LABEL` seed. In base mode an empty Graph label defaults to the graph
name (`kg_graph_name`) without writing a label row.
With `KG_SOURCE_REPO` set, refresh remains in customer mode and this row is inert.
The admin page and the admin MCP tool `set_kg_base_settings` both write this row.
Through `/mcp`, an admin can call `set_kg_base_settings` with
`{ "graphLabel": "My knowledge graph" }`.
Omit the argument to preserve it; send `null` or an empty string to clear it.
An empty argument object reads the settings without writing. The value is
validated before it is saved, using the same validator as the admin page.
The response includes `restartNeeded`, comparing the resolved configuration with
the source captured at boot, and `missing`, listing absent base values. Customer
mode (`KG_SOURCE_REPO`) takes precedence and reports no base-settings restart
requirement. The tool never restarts the orchestrator or starts a refresh;
restart remains a separate operator step. Namespace, graph name and Stardog
database are outside this tool's write scope.
Names accept letters, digits, underscores and hyphens, beginning with a letter
or digit; namespaces and endpoint/console/platform values must be absolute
HTTP(S) URLs without userinfo. Empty fields clear their rows, and partial updates
preserve omitted fields. In password mode a cleared Namespace or Graph name row
reads as its default.

The image decides the graph source, and `isRemoteKgStore()` is the one test of it:
true with the `/app/kg/.base-only` marker, false without it, whatever the stored
`kg_graph_source` row or the orchestrator's `KG_BACKEND` says. A local graph image
has no marker and serves its local graph; the Stardog image carries the marker and
serves Stardog. See [kg-architecture.md](kg-architecture.md#graph-source-types).

### Switching the source

`set_kg_graph_source` (admin, `src/restate/tools.ts`) is the only writer of
`kg_graph_source`, and the row it writes no longer selects the source. On a local
graph image a `stardog_run` request is refused with `local-graph-image` and “This
image has a local graph. The local graph is the only graph source on this image.”
This refusal comes after the lock answer and before the values check, the test
query, the save and the restart — so no query is billed and nothing changes. On the Stardog image,
`stardog_run` first refuses with `no-stardog-query-code` if the image lacks
`kg_query/stardog_search.py`. Deploy an orchestrator image built from a newer base
KG repository. That refusal also runs before checking values or billing a query.
Missing Database, Namespace or credential (a stored token or password mode)
returns `stardog-values-missing` (in password mode the Namespace has a default,
so a stored database is enough) with “Enter
Database, Namespace and the token, then save.” A source change is a deploy of the
other image; see [kg-architecture.md](kg-architecture.md#graph-source-types).

On the Stardog image with query code and values present, it sends one real COUNT query
(`src/stardog-client.ts`: in token mode the console `POST /api/token` exchange,
then the edge's `/edge/token`, with the stored values; in password mode basic
authentication at the query address), retrying for up to 6 minutes because a sleeping
endpoint takes 2–5 minutes to wake. In password mode, a query address that is not a
valid HTTPS URL stops the test at once. Only a passing test saves the row and restarts
the sidecar. A failing test changes nothing. `sidecar` saves and restarts with no
test, and is refused with `no-sidecar-graph` on the Stardog image. That refusal
carries the message “This image has no local graph. Stardog is the only graph
source on this image.” Changing to the other source requires deploying the other
image. A fresh call for the image’s own source tests and restarts its sidecar on
the Stardog image, or restarts without a test on a local graph image.

The switch is a Restate handler, so a client that gives up at its own timeout must
repeat the call with the same `Idempotency-Key`; the repeat attaches to the first
invocation instead of testing again. Restarting starts a sidecar that did not start
at boot and installs a probed provider, so `/mcp` lists the `kg_*` tools again
without an orchestrator restart. A switch whose restart cannot prove a serving
sidecar answers `{ switched: false, error: "sidecar-restart-failed", message }`
and logs `failed`; the row was saved before the restart, so `message` says so and
there is nothing to undo. A tested `stardog_run` call on the Stardog image and a
`sidecar` call on a local graph image both clear a recorded Stardog error, and
`GET /` reports
`sidecar.lastError: null`.

**The switch holds the KG refresh lock for its whole test, save and restart.** It
uses the `KgRepo` object's `inFlight` marker, so a switch and a refresh cannot
overlap: a switch started while a refresh (or a decision hold) owns the lock
answers `refresh-in-flight` immediately without testing, saving or restarting; a
second switch while one runs answers `switch-in-flight`; and `trigger` refuses a
new refresh while a switch owns the lock. The lock is released on success, a
failed test, a failed restart, and a cancelled invocation, so the next refresh is
then admitted. With no refresh rail configured (`kgRefreshToolDeps` is null) the
switch uses one fixed `KgRepo` key so two switches still cannot overlap.

When the effective source is a remote store (`isRemoteKgStore()`), the served
namespace is the stored `kg_namespace` row, or in password mode the default from
the database name when that row is empty — the same value `stardogChildEnv`
gives the sidecar child — even when `KG_NAMESPACE` disagrees or is unset and the
image has no `sources.yml`. A local sidecar graph keeps the `KG_NAMESPACE`, then
`sources.yml`, order.

Values are set without a refresh rail: `GET`/`POST /api/settings` carry the
non-secret fields (`kg_stardog_*`, `stardogTokenSet`, the effective `kgGraphSource`),
never the token, and `POST /api/kg/stardog` stores the token alone (an empty token
is a 400).

The token is encrypted in `model_protected_secrets` at
`kg-store:stardog-run-token`, with reference-bound authentication. The public
getter exposes `tokenSet`, never the token; missing or rotated `RUNNER_TOKEN_SECRET` makes
it false. Token updates fail explicitly when encryption or storage fails, and
roll back accompanying field changes. An empty token clears it. The child-env
builder exposes the decrypted token and must never be logged or returned to a
client. In password mode the dataset is `tag:stardog:api:context:all`. In token
mode it comes from the graph name: a stored name produces
`tag:stardog:kit:alias:<name>` with hyphens replaced by underscores; only when no
graph name is set does `KG_STARDOG_DATASET` apply. There is no dataset settings
row, and the KG page sends no dataset field.

| Image (the source) | Staged overlay with `parts/` | Child `KG_BACKEND` | Overlay variables | `KG_EMBEDDINGS_DEGRADED` |
| -- | -- | -- | -- | -- |
| Local graph image | no | inherited value removed; not set (start.sh's `rdflib` default) | none | as today |
| Local graph image | yes | inherited value removed; `nt_parts` | `KG_DATA_DIR`, `KG_PARTS_DIR` | as today |
| Stardog image | any | `stardog_run` | none: the remote store wins | never set |

The image decides the source; an inherited `KG_BACKEND` is removed on a local
graph image, whatever its value.
Remote serving (the Stardog image) ignores local overlays, including inherited
`KG_DATA_DIR` and `KG_PARTS_DIR`, and clears any stale embeddings-degraded flag.
Database search needs no local embeddings. On a local graph image the child still
gets only the local store value: `nt_parts` for a staged `parts/` overlay,
otherwise nothing so start.sh's `rdflib` default applies.

Build a local image with the base repository:

```bash
docker build -t ai-implement:stardog-local \
  --build-arg KG_SOURCE_REPO=BuildDownAI/bd-knowledge-graph-base \
  --secret id=kg_token,env=GH_TOKEN .
```

The build clones the default branch (`main`); the KGB store changes must land
there before the operator's live check. Run the image locally with the variables
above, using `KG_STARDOG_DB=builddown-kg`,
`KG_STARDOG_DATASET=tag:stardog:kit:alias:builddown_kg` (underscore), and
`KG_NAMESPACE=https://kg.builddown.dev/`, then call `kg_neighbors` through `/mcp`.
Do not set these variables on a deployed orchestrator for this check.

Each Stardog request is billed, including probes. The console counts usage in
Stardog Units (SDUs) for the time the endpoint is active. An inactive endpoint can
take five minutes to wake; the AII-1888 hand check observed about two minutes.
Remote probe and timeout behavior is described below.

## Deploying

**A plain `fly deploy` silently produces a sidecar-less image.** Deploy through the orchestrator itself, or with the manual command in [deployment.md](deployment.md#deploy-paths) when there is no orchestrator to ask.

Three separate mistakes each produce a silently degraded deploy, and each has happened repeatedly:

- **The build secret is required for the clone.** Without it the build fail-softs to a sidecar-less image rather than failing.
- **`--no-cache` is required.** A build secret is not part of the layer cache key, so a repeat deploy otherwise reuses a stale — possibly sidecar-less — clone layer even when the secret is present.
- **The token must be exported, not inlined.** An inline `GH_TOKEN=... fly deploy ... "$GH_TOKEN"` prefix does not affect same-line expansion and passes an empty secret.

Self-deploy carries all three by construction: they are assembled in one place and a test asserts each is present, so they cannot be dropped the way a hand-typed command can. The exported-token trap disappears entirely there, because the secret is passed as an argument rather than through a shell.

A release that boots is not necessarily a release that serves, and the difference is invisible from the Fly dashboard. **After a self-deploy** the orchestrator checks itself: the process that comes up in place of the one that started the deploy runs the liveness probe described below and records whether its own image actually serves, and `/admin#deployments` shows the result. A release made any other way records nothing, because no deploy hold was taken for it — those still need the manual check below.

The self-deploy record is now honest about the KGB-28 failure mode (AII-648): a sidecar can come up — `KG_SIDECAR_URL` gets set, the readiness poll answered — and still not actually serve `kg_*` tools, because the Python MCP SDK's streamable-HTTP transport can reject a stateless `tools/list` with `400 Missing session ID`. Before this probe existed, that shipped as `deployed-ok`: the deploy record only checked whether `KG_SIDECAR_URL` was set, not whether the sidecar actually answered a real query. Two things had to change together, in the same file (`src/kg-provider.ts`) — the proxy has to tolerate a session-demanding sidecar for real MCP traffic (AII-649), and the boot-time record has to stop trusting the env var alone (this issue). They're separable in principle but landed together because both touch `sendWithSessionRetry`.

To check by hand, poll the health check **`GET /`**: `sidecar.reachable: true` with `toolsListed: true` means the boot-time probe passed, and `sidecar.checkedAt: null` means no sidecar was ever probed — a sidecar-less release. Polling `/mcp` for a 401, or `/.well-known/oauth-protected-resource` for a 200, proves only that `OAUTH_REDIRECT_BASE_URL` is set.

### Verifying more than "it answers"

A 401 proves the endpoint is alive and OAuth-gated. It does not prove the graph is queryable.

The clone copies the KG's `sources.yml`, which pins the IRI namespace. Without it the server falls back to a placeholder namespace and every type-filtered `kg_*` tool returns empty — the graph loads, queries match nothing, and nothing errors. Verify a deploy with a real query (`kg_search` returning non-empty, or `degraded:false` in a `kg_hybrid_search` response), not just the 401.

**The orchestrator now runs that verification itself at boot, rather than only telling an operator to do it by hand (AII-648).** Right after `sidecar.start()` sets `KG_SIDECAR_URL`, `main()` calls `SidecarMemoryProvider.probe()`: a session-tolerant `tools/list` (reusing the same `sendWithSessionRetry` handshake `listTools` and `callKgTool` use) that must return the six required `kg_*` tool names (`kg_repo_history` is optional, so an older sidecar without it still probes healthy), followed by one cheap `tools/call` — `kg_neighbors` on the served graph's spine IRI (`<namespace>resource/graph/spine`, namespace read from whichever `sources.yml` is actually being served — the runtime overlay if one is staged, else the baked image) with `limit: 1` — that must come back a JSON-RPC `result`, not an `error`. The boot log carries the outcome: `[kg] sidecar probe: ok (6 required tools)` or `[kg] sidecar probe FAILED: <reason>`.

The result lives in a module-level `sidecarHealth` record (`{ reachable, toolsListed, lastError, checkedAt }`, exported from `src/kg-provider.ts`) and `isKgUnavailable()`, which is `true` when that record carries an error — a failed last completed probe, or a remote store that has not answered tool calls for five minutes (below) — while a sidecar that has never been probed is not reported as unavailable. Every failed `listTools` or `callKgTool` also triggers a re-probe, throttled to at most one real sidecar round-trip per 60 seconds so a persistently down sidecar doesn't double every failing request's latency. The boot-time probe itself is never subject to that throttle — the first check always runs.

Every buffered sidecar request the provider makes — the session handshake, `listTools`, `callKgTool`, and both probe steps — carries a 10-second request timeout, the same bounding pattern `KgSidecar`'s own readiness poll uses (2s, scaled up here because these calls run a real query rather than just checking that the port accepts connections). Without this, a sidecar that accepts the connection but never answers — the process is up, `[kg] sidecar ready` already logged, but `tools/list` or `kg_neighbors` hangs — would leave `main()`'s `await memoryProvider.probe()` unresolved forever, which blocks `startServer()` (so the health check, admin UI, and poll loop never come up) and `postBootNotice()` (so not even `deployed-not-serving` gets recorded) — a strictly worse outcome than the silently-wrong `deployed-ok` this issue exists to fix. A timed-out request resolves `ok: false` rather than retrying the session handshake, so the worst case for a hung `tools/list` is one timeout, not a multiple of it.

### Remote store wake-up and probes

On the Stardog image (the child runs `KG_BACKEND=stardog_run`), a sleeping endpoint is normal and each store call is billed. Boot makes one store query to wake the endpoint and detect configuration errors. After boot, recovery probes use `tools/list` only; they never query the store. Local stores retain the behavior described above.

| Event on a remote store | Result |
| -- | -- |
| Boot probe: `tools/list` fails | Unavailable, as today |
| Boot probe: `kg_neighbors` answers | Healthy |
| Boot probe: `kg_neighbors` stops with `ETIMEDOUT` | Healthy, `lastError` null. Log `[kg] remote store did not answer in 10 s; it is possibly starting` |
| Boot probe: `kg_neighbors` returns a store failure result | Unavailable; `lastError` and the recorded store error are the first text message, cut to 200 characters (or `store call failed` if absent) |
| Boot probe: `kg_neighbors` returns a JSON-RPC error | Unavailable; the recorded store error and `lastError` are the sidecar's message, cut to 200 characters |
| Boot probe: the `kg_neighbors` step has a handshake failure or an unparseable response | Unavailable with the normal probe diagnostic. No store error is recorded; a successful list-only probe clears it |
| Post-deploy warm-up probe | `tools/list` only. It never calls the store and keeps a recorded store error |
| A tool call returns a store failure result | The caller receives the original result. No recorded store error is cleared, no healthy result is recorded, and no re-probe runs |
| `maybeReprobe()` after a failed call | `tools/list` only. It never calls the store |
| `probeKgSidecarIfUnavailable()` each poll cycle | `tools/list` only. It never calls the store, and it does not clear a store error from the boot probe or from a series of tool-call time limits |
| A tool call returns a result that is not a store failure | Clears a recorded store error and ends the time-limit series: health becomes `reachable`, `toolsListed`, `lastError` null |
| A tool call stops with `ETIMEDOUT` | Returns `{ ok: false, error: "The knowledge graph store is starting. Try again in two minutes." }`. Below the series limit: no health change, no re-probe |
| A tool call stops with `ETIMEDOUT` for `STORE_START_LIMIT_MS` (5 minutes) or more | The same two-minute answer, and `lastError` becomes `The knowledge graph store has not answered since <ISO 8601 time of the series' first time limit>`. A start takes about two minutes, so 5 minutes without an answer is not a start. A time limit more than 5 minutes after the previous one starts a new series, so calls far apart never add up. No extra request, no re-probe. Any result that is not a time limit ends the series, as does a tested store switch; a tool call with a good result clears the error |
| A tool call returns a JSON-RPC error | The sidecar's message, as today |

A store failure result has `result.isError: true`. The Python MCP SDK returns raised tool exceptions as `{ result: { isError: true, content: [{ type: "text", text: "Error executing tool kg_neighbors: bad token" }] } }`, rather than a JSON-RPC `error`. The first content entry of type `text` supplies the message, limited to 200 characters; without one, the message is `store call failed`. These rules apply only to remote stores; local behavior is unchanged.

The request timeout remains 10 seconds so boot stays bounded. The store call continues in the sidecar after the orchestrator stops waiting, allowing the endpoint to wake for a later user call. Successful list-only probes preserve a store error — from the boot probe or from a series of tool-call time limits — until a user tool call succeeds.

The time-limit series is in memory on the provider instance (`AII-2644`), like `storeError`, so a restart ends it and the boot probe then makes one store query. The recorded error is kept in `storeError` as well as in the health record, because the next list-only probe records `lastError: this.storeError`. A good tool-call result clears it, as does the boot wake-up branch of a full probe, a tested store switch (`clearStoreError()`) or a restart, so `kg.unavailable` stays in `list_orchestrator_warnings` until the store answers — and the recovery check that state starts each poll keeps it rather than replacing it. A tested store switch also ends the time-limit series: the switch test answered the store, so a single time limit on the newly tested store starts a new series instead of inheriting the age of one that began before the store answered. `readServedStamp` calls the sidecar directly and is not part of the series.

**The deploy record now reflects the probe, not just the env var.** **Superseded:** the boot-time `decideDeployOutcome` that wrote `deployed-not-serving` from the probe is gone; the outcome now comes from the `SelfDeploy` object (`deployed-ok` on `succeeded`), and probe health is reported by `GET /` and `get_kg_status`. This is the detection half only (AII-648); a follow-on issue plumbs `isKgUnavailable()` and `sidecarHealth` into `GET /`, `get_kg_status`, `get_tenant_health`, and the Deployments admin page.

### Building without the sidecar

```bash
docker build .                 # local, no secret
fly deploy --remote-only       # degraded: /mcp serves without kg_* tools, all other routes healthy
```

## MCP OAuth

`/mcp` returns 401 with a `WWW-Authenticate` header pointing at `/.well-known/oauth-protected-resource`. A compliant client discovers the authorization server from there and completes an RFC 6749 authorization-code flow with PKCE.

| Endpoint | Purpose |
|----------|---------|
| `POST /mcp/register` | RFC 7591 dynamic client registration — returns `client_id` |
| `GET /mcp/authorize` | Starts the PKCE flow; delegates to the configured OIDC provider |
| `GET /mcp/callback/{provider}` | OIDC callback; applies the allowlist, mints a 5-minute auth code |
| `POST /mcp/token` | `authorization_code` exchanges code + PKCE verifier for an access token and a refresh token; `refresh_token` rotates both |
| `GET /.well-known/oauth-protected-resource` | Resource metadata pointing at the authorization server |
| `GET /.well-known/oauth-authorization-server` | RFC 8414 authorization-server metadata |

Authorization is **fail-closed**, against the same allowlist the admin UI uses — which is database-backed and edited at `/admin#access`, with single-address additions through `add_access_entry`, and `OAUTH_ALLOWED_DOMAINS` / `OAUTH_ALLOWED_EMAILS` seeding it until the first save. See [access-model.md](access-model.md).

The list is re-checked on **every `/mcp` request**, not only at sign-in. An access token otherwise outlives a removal by up to its full hour; re-checking closes that window to a single request. A removed identity gets the same 401 an invalid token does, while an unreadable allowlist answers 503 — a database fault must not look like a revoked token.

### Token lifetimes and rotation

Access tokens default to one hour and are configurable through `MCP_ACCESS_TOKEN_TTL` (seconds). Refresh tokens live **30 days**, so a client re-authenticates in a browser roughly monthly rather than hourly.

Refresh is **rotating with reuse detection**. Each refresh mints a replacement in the same rotation chain, tracked by a `family_id` on the `mcp_refresh_tokens` table. Presenting an already-rotated token is treated as a replay: the entire family is deleted and a warning is logged, so a stolen token cannot be used alongside the legitimate client — both are forced back through a full sign-in.

Registration is bounded in the same spirit: a dynamically registered client that never completes its first authorization is pruned after 24 hours, and expired refresh tokens are swept on the same pass.

`MCP_ALLOWED_REDIRECT_ORIGINS` controls which callback origins dynamic clients may use. Loopback IP-literal HTTP callbacks are allowed by default; any other HTTPS origin must be listed explicitly, and arbitrary HTTPS callbacks are denied.

The orchestrator never forwards a caller's request to the sidecar. Since AII-711 a `kg_*` tool call is a handler on the `orchestratorTools` Restate service that calls `MemoryProvider.callKgTool(name, args)`, which sends its own JSON-RPC `tools/call` to the sidecar with the probe headers and no caller credential, so the sidecar never sees the caller's token. It should be reachable only from loopback.

Register two additional redirect URIs in the provider consoles, alongside the admin-UI ones:

- `${OAUTH_REDIRECT_BASE_URL}/mcp/callback/google`
- `${OAUTH_REDIRECT_BASE_URL}/mcp/callback/microsoft`

## Memory sizing

Fastembed models load into process memory at startup. A small model such as `BAAI/bge-small-en-v1.5` is ~130 MB on disk but expands to roughly 300–400 MB resident. With the orchestrator's own Node footprint of 100–150 MB, **256 MB Fly machines are too small** and will OOM-kill one process or the other.

Minimum with the sidecar is **512 MB** for serving alone. The refresh rail needs more: its materialize step runs as a second Python process beside the serving sidecar, and at ~31.6k quads it reached 271 MB RSS and was OOM-killed on a 512 MB machine (2026-09-08). **1 GB** is the working size for an orchestrator that refreshes its graph in place.

```toml
[[vm]]
  size = "shared-cpu-1x"
  memory = "1gb"
```

`fly.toml` ships 1 GB as the base default. Adjust per client in `clients/<slug>.toml`.

## Memory provider contract

The orchestrator abstracts KG access behind a `MemoryProvider` interface (defined in `src/kg-provider.ts`). The bundled sidecar is provider `"sidecar"` and is selected by default. An external implementer can build a conforming provider without reading orchestrator source; this section is the authoritative contract.

### The capability contract

Every `MemoryProvider` maps to up to seven MCP tool names. The provider declares which it can serve via a `MemoryProviderCapabilities` object; callers degrade gracefully when a capability flag is `false`.

| Capability flag | MCP tool names | Degradation when `false` |
|---|---|---|
| `hybridSearch` | `kg_hybrid_search`, `kg_search`, `kg_semantic_search` | Tools are absent from `tools/list`; a `tools/call` for any of them returns a tool result with `isError: true` and the text `Tool not supported by this memory provider: <tool>` |
| `neighbors` | `kg_neighbors` | Same — absent from list, `isError` on call |
| `path` | `kg_path` | Same |
| `provenance` | `kg_provenance`, `kg_repo_history` | Same |
| `stalenessStamp` | *(no dedicated tool — served via `kg_neighbors` on the spine IRI)* | Callers that check graph freshness skip the staleness check or treat the result as unknown |

The `kg_*` handler enforces the capability filter (`src/restate/tools.ts`): a `tools/call` for a tool whose capability is `false` returns a tool result `{ isError: true, content: [{ type: "text", text: "Tool not supported by this memory provider: <tool>" }] }` at HTTP 200 — never a 503 and never a proxy error. Before AII-711 the same refusal travelled as a JSON-RPC `-32601` error; the text is unchanged and is what the skills layer's dual-target degradation rules key on.

### Interface

```typescript
interface MemoryProviderCapabilities {
  hybridSearch: boolean;
  neighbors: boolean;
  path: boolean;
  provenance: boolean;
  stalenessStamp: boolean;
}

interface MemoryProvider {
  readonly id: string;
  readonly capabilities: MemoryProviderCapabilities;
  listTools(body: Buffer, headers: http.IncomingHttpHeaders): Promise<unknown[]>;
  callKgTool(name: string, args: Record<string, unknown>): Promise<KgToolResult>;
}

type KgToolResult = { ok: true; result: unknown } | { ok: false; error: string };
```

- `id` — unique string identifying the provider (e.g. `"sidecar"`).
- `capabilities` — declare gaps up front; the orchestrator reads this once per request and filters the advertised tool list accordingly.
- `listTools` — return the MCP tool-definition objects (same shape as a JSON-RPC `tools/list` result) that this provider can serve. Only tools whose capability flag is `true` should appear here; the orchestrator will not enforce a second filter.
- `callKgTool` — run one `kg_*` tool and return its parsed JSON-RPC `result`, or `{ ok: false, error }` with a human-readable message. Called by the `kg_*` Restate handlers only for tools that cleared the capability check; it never receives the caller's credential and never writes to an HTTP response. The bundled provider's error texts are `KG sidecar unavailable: connection refused`, `KG sidecar error`, or the sidecar's own JSON-RPC error message.

### Session handling

Every sidecar response is buffered and parsed as JSON or SSE. A 400 or 404 is also classified to determine whether a session handshake and retry are needed.

The bundled `SidecarMemoryProvider` prefers a stateless sidecar: `listTools` and `callKgTool` each send a single POST with no MCP session, and that request count never grows when the sidecar answers straight away. A stateful sidecar — the Python MCP SDK's streamable-HTTP transport defaults to this — is tolerated rather than fatal: on a `400` "Missing session ID" rejection, the provider performs a lazy `initialize` → `notifications/initialized` handshake against the same sidecar URL, caches the returned `mcp-session-id` on the provider instance, and retries the original call once with that header attached. The cached id is negotiated once per process lifetime and reused by `listTools`, `callKgTool` and `probe`, not renegotiated per request. A `404` on a previously-used session clears the cached id and re-initializes exactly once. At most one handshake and one retry happen per inbound call — if the handshake itself fails, the original rejection is surfaced rather than retried again.

`probe()` (the liveness check described above) is a third consumer of this same handshake path — it shares `sendWithSessionRetry` rather than issuing a raw, session-less request, so a sidecar that demands a session behaves identically for the probe as it does for real `tools/list`/`tools/call` traffic.

### Provider selection

The active provider is chosen at boot from the `MEMORY_PROVIDER` environment variable (default: `"sidecar"`). Per-mapping override is stored in the `memory_provider_id` column on the `mappings` table (TEXT, nullable, JSON-ready for future per-phase selection); it is not yet surfaced in the admin UI, and is not yet consulted at request time — `handleMcpRequest` uses the single global provider resolved at boot. This is scaffolding for future per-mapping routing.

### Building a conforming external provider

1. Implement `MemoryProvider` in TypeScript (or any language that can be imported/loaded into the orchestrator process).
2. Declare your `capabilities` conservatively — `false` for any tool you cannot reliably serve.
3. In `listTools`, return only tools whose capability is `true`.
4. In `callKgTool`, handle every tool the capabilities declare as true and never throw: resolve `{ ok: false, error }` for anything you cannot serve, so the handler surfaces the text as an `isError` tool result.
5. Register the provider in `resolveMemoryProvider()` in `src/kg-provider.ts` and add `MEMORY_PROVIDER=your-id` to `.env.example`.

## Orchestrator-native diagnostic tools

These tools need no working sidecar. Since AII-711 they are handlers on the `orchestratorTools` Restate service (`src/restate/tools.ts`), discovered by `/mcp` from Restate's admin API; the door itself serves only `get_session_identity` and the two fixed tools ([mcp-server.md § The two fixed tools](mcp-server.md#the-two-fixed-tools)).

| Tool | Description |
|---|---|
| `get_tenant_health` | Runner mode, in-flight job count, pending gap-fill queue count, project count, KG degraded flag |
| `get_kg_status` | KG refresh rail state — stage, served snapshot stamp, last refresh outcome and gate. Same object as `GET /api/kg/status`, callable without an admin token |
| `get_runner_mode` | Global runner mode and its source (env / db / default) |
| `list_projects` | All project mappings with per-project settings |
| `list_in_flight_jobs` | Currently dispatching or running jobs with elapsed time |
| `get_issue_dispatch_status` | Dispatch state for a specific issue identifier |
| `get_issue_report_card` | Full dispatch history, telemetry, and approval status for an issue |
| `get_fleet_report` | Aggregated per-repo stats over a configurable look-back window |
| `get_deploy_posture` | Deploy posture summary — see below |

### `get_deploy_posture`

No inputs. Returns a read-only snapshot of deploy and runner-channel state. The fields, and when a merged change reaches a run, are in [When a change reaches a run](runner-images.md#when-a-change-reaches-a-run).

## Repository layout

`kg/` holds only a `.gitkeep` placeholder in git — the actual server code and snapshot are cloned at build time and never committed. The directory is excluded from workflow sync and never copied to target repos.
