# Knowledge-graph architecture

End-to-end shape of the knowledge graph: the two repositories it spans, the technology at each
lifecycle stage, and the single fact that governs every operational decision — **the orchestrator
and the KG are one deployable unit.**

Reference for the configured KG source repository (set via `KG_SOURCE_REPO`; unset builds with base code for Stardog,
inactive until stored Stardog values exist), the base repository’s `kg_ingest/` and `kg_query/`,
and the customer’s `snapshot/` directory, the KG stages of `Dockerfile`, `docker-entrypoint.sh`, and
`src/deploy.ts`. For the `/mcp` endpoint, the OAuth flow, and the ways a build ships degraded, see
[kg-sidecar.md](kg-sidecar.md). For deploy paths and their flags, see [deployment.md](deployment.md).

## The monolith

The orchestrator, the MCP proxy, and the knowledge graph's data ship in **one Docker image**, run in
**one Fly machine**, and carry **one release version**. There is no separate KG service, no separate
app, no separate lifecycle. The sidecar listens on `127.0.0.1:8765` and is unreachable from outside
the container.

This is a deliberate trade: it removes a service to operate, a network hop, and a second set of
credentials. What it costs is that graph data and orchestrator code cannot move independently. Six
consequences follow, and every one of them has surprised somebody.

### A data refresh is a code deploy

Updating the graph means building a new image and replacing the machine. The `SelfDeploy` object takes a deploy
hold first, so **dispatch stops**, then waits for in-flight work to drain — up to 75 minutes, after
which the deploy fails rather than interrupting a run. A KG refresh during a busy period therefore
either waits or fails.

Refreshing the graph is an operational event on the pipeline, not a data-only change. Plan it like
a release.

### Base code for a remote store

With no `KG_SOURCE_REPO`, the image downloads the public `KG_BASE_REPO` (default
`BuildDownAI/bd-knowledge-graph-base`) main branch using a remote Dockerfile `ADD`.
Both customer and base-only artifact stages download this tarball. BuildKit checks
the tar content on each build. Extraction
strips the top directory
and copies `kg_query`, `kg_ingest` (imported by query code), and `requirements.txt`;
no snapshot, `sources.yml`, or Git checkout is included. The tar's pax comment
records the commit in `/app/kg/.base-commit`, and `.base-only` marks this mode.
The tar is removed, and the common start script and venv steps apply.

The marker names the image's graph source: it *is* the remote store. Startup logs
the base commit and starts the sidecar only with a stored database, a
namespace, and a credential: a decryptable token or
[password mode](kg-sidecar.md#serving-from-a-remote-store). In token mode the
namespace must be stored; in password mode an empty one defaults from the
database name. Without those values,
no sidecar starts or gets probed, and `/mcp` has no KG tools. First boot seeds the database, endpoint, console,
namespace, and encrypted token from the environment; no variable or stored row
selects the source, only the image. Stored values govern subsequent starts; the
dataset remains an environment fallback when there is no stored graph name. In
[password mode](kg-sidecar.md#serving-from-a-remote-store) the dataset is
`tag:stardog:api:context:all`. Token
encryption requires `RUNNER_TOKEN_SECRET`; if storage fails, boot continues with a
warning and no token row, and the next boot retries the seed.

### Graph source types

One image serves one graph source, and search never reads two. The image alone
decides which source it is — a variable and a stored row do not select it — so a
running orchestrator cannot switch between the local graph and Stardog.

Two image types exist. A **local graph image** has a graph baked into the image
(a customer `KG_SOURCE_REPO` clone, or a staged `/data/kg/current` overlay) and no
`/app/kg/.base-only` marker. A **Stardog image** carries `/app/kg/.base-only` and
no local graph, and takes its sidecar code from the base KG repo.

| | Local graph image | Stardog image |
|---|---|---|
| How to tell it apart | No `/app/kg/.base-only` marker | `/app/kg/.base-only` present |
| Local graph in the image | Yes (baked and/or staged overlay) | No |
| What search reads | The local sidecar graph | Stardog, through the sidecar's `stardog_run` store |
| What a refresh updates | The local graph: the staged overlay, and the image on the next deploy | Stardog: the base-mode refresh loads the package into the database, through `kg_stardog_run_platform` in token mode and directly in password mode |

`isRemoteKgStore()` is the one test of the image type: it answers from the marker
alone. `KG_BACKEND` and the stored `kg_graph_source` row do not select the source.
`KG_BACKEND` stays only as the value the orchestrator passes to the sidecar child
process (`stardog_run` on the Stardog image; the local store value on a local
graph image).

**Changing the source is a deploy of the other image.** There is no in-place
switch: `set_kg_graph_source` refuses `stardog_run` on a local graph image
(`local-graph-image`) and `sidecar` on the Stardog image (`no-sidecar-graph`).
Each store keeps its data while the other image runs: building and deploying the
other image replaces the machine, but the local graph's snapshot in the KG repo
and the Stardog graph it imports into are both retained and neither is deleted by
the deploy.

A later source type (the Databricks ontology) is not built. When it is, it joins
at the same rule: the image decides the source, and changing to or from it is a
deploy of the other image.

### The two Stardog import paths

A base-mode refresh imports the package into Stardog in one of two ways, chosen
by the same password mode that chooses the sign-in. Both run inside the same
journaled `stardog-import` step and return the same result shape, so the
workflow, its step names and its journal are the same in either mode.

- **Token mode** posts the package to the platform's kit import and follows its
  events. Before the POST it sends one `CLEAR SILENT GRAPH <iri>` for each data
  graph named in `kit.yaml`, and never clears the schema graph.
- **Password mode** loads the package straight into the database with the Graph
  Store protocol, because the kit import needs a person's API token and a
  Stardog user has none. It sends one `CLEAR SILENT ALL` update, then one `PUT`
  per distinct graph, in first-appearance order; entries that share a graph
  travel in one request, because a `PUT` replaces the whole graph. Each request
  stops at the earlier of its own five minutes and the load's 12-minute total.
  It makes no request to the console or the platform, `stardog-wait` answers
  `done` without a request, and the package's `options` are not applied.

A slot database holds one package only, which is why password mode clears the
whole database: a part the new package does not have must not stay, and the
verify step counts every graph in it. Point password mode only at a database
that holds nothing but this package.

`data/cards.nt` loads into `tag:builddown:kg:cards`, not the graph its `kit.yaml`
entry names. This is a contract value with the control plane: its slot script
puts that graph in the semantic search option of each new database (CON-376), so
the semantic search finds a card only when the cards load into it. Every other
file keeps the graph of its entry, and `ontology.ttl` must name
`tag:stardog:api:context:schema`. A database that password mode has loaded keeps
its `tag:builddown:kg:cards` graph if it later goes back to token mode, because
the token clear names only the data graphs in `kit.yaml`.

### A code deploy is a data refresh

With a customer `KG_SOURCE_REPO`, the Dockerfile clones the KG repository with `git clone --depth 1` and **no ref pin**, so every build
takes whatever is on that repository's default branch (`main`) at that moment.

With a non-empty `kg_token` build secret, `/app/kg/kg_query`, `kg_ingest`, and
`requirements.txt` come from the base tarball; only `snapshot/` and `sources.yml`
come from the customer repository. Customer code and requirements are ignored.
The customer build never writes `.base-only`, so search uses the local graph.
Without the secret, no KG code or customer data is copied: there is no `kg_query/`,
`start.sh`, or sidecar. The downloaded tarball is removed in either case.

An orchestrator release that touches nothing about the KG will still re-materialize the graph from
the newest committed snapshot. **The graph's age stamp can change without anyone running a refresh.**
An operator who deploys a code fix and then finds the graph newer than they left it is seeing this,
not a bug.

The reverse also holds: a deploy picks up whatever snapshot is on the default branch when it builds.
The rail (`POST /api/kg/refresh`) is the only path that writes `snapshot/`; the laptop never pushes it.

### A broken snapshot blocks unrelated code deploys

Of the four KG build stages, three fail soft. The graph materialize step does not — it is the one KG
stage with no fallback, so a snapshot that will not parse fails the whole image build.

That is correct for the graph and awkward for everything else: while the KG default branch carries a
bad snapshot, **no orchestrator deploy succeeds**, including a fix for an unrelated production
problem. The recovery is to repair or revert the snapshot in the KG repository first.

### Rollback is all-or-nothing

Rolling the orchestrator back to an earlier release rolls the graph back with it. The two cannot be
versioned apart, because they are the same artifact.

### Coupling is at deploy time, not run time

The monolith does **not** couple availability. Sidecar failure is non-fatal at every stage: a missing
entry point, a crash, or a readiness timeout all leave `KG_SIDECAR_URL` unset and let the orchestrator
boot normally. `/mcp` degrades and every other route is unaffected.

So a dead graph never takes the pipeline down. Only a *deploy* joins their fates.

### Resources are shared

The machine runs at **1 GB** — raised from 256 MB for the sidecar in AII-322, and from 512 MB on
2026-09-08 when the refresh rail's materialize step was OOM-killed at ~31.6k quads (see the history
table). The published setup docs still describe 256 MB, which is right only for an orchestrator built
without the KG.

Memory is also shared at build time, and that has bitten once already: the embed step was OOM-killed
at ~21k quads once DocSection cards entered the graph (KGB-8). Growth in the graph is a constraint on
the image build, not only on query latency.

## The five stages

| Stage | Name | Where | Note |
|---|---|---|---|
| 1 | **Ingest** | local machine, python ≥ 3.10 | the only stage that fetches source data |
| 2 | **Commit** | git — `snapshot/parts/*.nt` | the transport between the repos |
| 3 | **Build** | Docker: node:24-slim + python venv | the graph is materialized here |
| 4 | **Serve** | Fly machine, 1 GB | lazy load on first query |
| 5 | **Access** | MCP client over HTTPS + OAuth | |

The repository boundary sits between stages 2 and 3. The configured KG source repository owns the
mechanism and the data. `AI-Implement` owns the image, the proxy, and the release.

### Stage 1 — Ingest

Runs on an operator's machine. **Nothing here runs in production**; the container ships no ingest path.

| Library | Role |
|---|---|
| `rdflib` >= 7.0 | Builds the graph. Every ingest module emits triples. |
| `pyshacl` >= 0.30 | Validates against `ontology/shapes.ttl`; reports `SHACL conforms`. |
| `python-frontmatter` | Parses ADRs, plans, and solutions docs into `kg:Decision` / `kg:Learning`. |
| `requests` | Linear GraphQL API. Raises without `LINEAR_API_KEY`, so a tracker run never silently produces an empty graph. |
| `beautifulsoup4` + `lxml` | Crawls documentation sites into `DocSite` / `DocPage` / `DocSection`. Imported lazily. |
| `pyyaml` | Reads `sources.yml`, the scope manifest. |
| `subprocess` → `git`, `gh` | The git spine: commits, files, PRs. No Python git binding. |
| `fastembed` + `numpy` | Builds the vector index. Imported lazily, so the core ingest never depends on them. |

The graph has two layers. The **spine** is deterministic — git, GitHub, tracker. The **semantic**
layer is parsed or extracted, and every node carries provenance. Vocabularies are `rdf`, `rdfs`,
`owl`, `prov`, `dcterms`, `skos`, `foaf`, `xsd`, defined in `ontology/kg.ttl`.

The ingest stamps `dcterms:modified` on the spine IRI before serialization (AII-326), so the age
lands in the committed snapshot rather than being computed at build time.

### Stage 2 — Committed formats

| Artifact | Format | Committed | Size |
|---|---|---|---|
| `snapshot/parts/*.nt` | N-Triples, split by subject type, sorted | Yes | ~5.7 MB |
| `snapshot/digest.md` | Markdown inventory, one line per issue | Yes | ~44 KB |
| `out/graph.trig` | TriG — the loadable form | No, gitignored | ~15 MB |
| `out/embeddings.npz` | NumPy zip: vectors, iris, types, titles, snippets, meta | No, gitignored | — |

Determinism is the point. No blank nodes, stable IRIs from stable keys, everything sorted, no
timestamps in the parts. Identical data produces identical bytes, so a tracker refresh shows a diff
in `issue.nt` and `comment.nt` and nothing else. `cat snapshot/parts/*.nt` reconstitutes the graph,
which makes the parts a checked-in backup as well as a transport.

### Stage 3 — Image build

| Step | Technology | On failure |
|---|---|---|
| Clone the KG repo | BuildKit `--mount=type=secret` | Soft — sidecar-less image |
| `pip install` into `/app/kg/.venv` | `python3 -m venv` | Soft |
| Warm the model | `fastembed`, ONNX into `FASTEMBED_CACHE_PATH` | Soft — lexical only |
| Materialize `--no-embed` | `rdflib` reads `*.nt`, writes `graph.trig` | **Hard — build fails** |
| Materialize with embed | `fastembed` + `numpy` | Soft — writes `.embeddings-failed` |

The base image is `node:24-slim`, not Alpine: `fastembed` and `onnxruntime` ship glibc wheels only.

Every soft failure that skips real work must leave a receipt. The embed step writes
`/app/kg/.embeddings-failed`, which `docker-entrypoint.sh` turns into `KG_EMBEDDINGS_DEGRADED=1` at
boot, surfaced as `kgDegraded` on `GET /`, in the deploy notification, and in `get_tenant_health`
(AII-422). See [deployment.md](deployment.md#kg-embeddings-health).
Liveness is a second, independent signal: the probe's result — and a remote store that has not answered tool calls for five minutes — is surfaced as `kgUnavailable` and
`sidecar` on the same three reads and in the Knowledge graph card on the Knowledge Graph Pipelines page
(`/admin#kg-pipelines`; AII-648, AII-650). See [deployment.md](deployment.md#kg-sidecar-health).

### Stage 4 — Serve

**Python sidecar** on `127.0.0.1:8765`:

| Library | Runtime role |
|---|---|
| `mcp` (FastMCP) | The MCP server. `transport="streamable-http"` under `KG_HTTP=1`, else stdio. |
| `rdflib` | The database. Parses `graph.trig` into a `Dataset`, flattens quads into one union `Graph`, runs SPARQL SELECT in process. |
| `numpy` | Cosine similarity as one normalized matrix-vector product. No ANN index at this scale. |
| `fastembed` | Embeds the **query** at request time — `BAAI/bge-small-en-v1.5`, 384 dimensions, ONNX, no torch. |
| `requests` | Only on the Stardog image (`/app/kg/.base-only`), where the sidecar child gets `KG_BACKEND=stardog_run`. The store seam is committed: see ADR 050. |

**Node orchestrator**, same container:

| Library | Runtime role |
|---|---|
| `node:http` / `node:https` | `src/mcp.ts` is a hand-written JSON-RPC proxy. It uses no MCP SDK. |
| `openid-client` | OIDC delegation for `/mcp/authorize`. |
| `node:crypto` | PKCE, auth codes, token hashing. |
| `better-sqlite3` | `mcp_refresh_tokens` and the rest of the SQLite file. |

**Loading is lazy.** Three singletons build on first use, not at boot: the store parses `graph.trig`
on the first `kg_*` call, the index reads `embeddings.npz` on the first semantic query, and
`TextEmbedding` loads ONNX weights from the baked cache once.

The entrypoint's readiness poll only proves the port accepts connections — any HTTP response counts.
The first real query pays the parse and the model load. **Booting is not serving**, and this is why.

### Stage 5 — Search behaviour

`kg_hybrid_search` is the preferred tool. It fuses lexical SPARQL and vector cosine with Reciprocal
Rank Fusion (`RRF_K = 60`). An exact-identifier boost of `1.0` dominates any RRF sum (~0.03), so issue
keys and `SCREAMING_SNAKE` flags lead. A missing index sets `degraded: true` and returns lexical
results; it never raises.

Six read-only KG tools: `kg_search`, `kg_semantic_search`, `kg_hybrid_search`, `kg_neighbors`,
`kg_provenance`, `kg_path`. The orchestrator adds its own diagnostics — `get_tenant_health`,
`list_projects`, `get_fleet_report` and others — which answer from SQLite and need no sidecar.

## Freshness

**There is no runtime ingestion.** Nothing crawls or re-materializes while the orchestrator runs.
Graph age has two inputs: when the snapshot was committed, and when the image was built. A perfectly
healthy sidecar can serve a months-old view, and nothing in a query response says so.

The one reliable signal is `dcterms:modified` on `https://kg.builddown.dev/resource/graph/spine`,
read with `kg_neighbors`. Compare it against the ingest date. An unchanged stamp after a deploy means
the build served the old snapshot — usually because the push had not landed, or because the remote
builder's git cache served a stale `--depth 1` clone. Both are benign. Wait, redeploy, re-verify.

## Process: refreshing the graph

With the refresh rail (AII-426), publishing data no longer rides a release. Run `bd-kg-refresh`,
or these steps by hand.

1. Reconcile scope in `sources.yml` (through a PR on the KG repo when it changes) — the rail runs the ingest and pushes the snapshot itself; no laptop ingest, no laptop push.
2. **Trigger the refresh**: the `trigger_kg_refresh` MCP tool (admin role; this is what `bd-kg-refresh` calls),
   `POST /api/kg/refresh` with an admin session token, or **Refresh graph now** on the Knowledge Graph
   Pipelines page (`/admin#kg-pipelines`) — all three run the same handler. `202` = accepted; `409` = a refresh or a deploy is
   already in progress; `422` = callback not configured or credential preflight failed (see below). The orchestrator
   first runs a **credential preflight** (probing the KG write token and the installation-wide
   dependency token against every `code_repo` and `secondary_repos` slug in `sources.yml`) and
   returns `422 preflight-failed` immediately if any grant is missing — before any dispatch or
   staging attempt. The preflight also adds an advisory `base:drift` row (AII-598) reporting how
   many commits the KG repo is behind `sources.yml`'s `base_repo:` key (default
   `BuildDownAI/bd-knowledge-graph-base` when absent) — it never contributes to the 422 refusal,
   it only informs. Then it checks whether the source repo snapshot SHA matches the last recorded SHA:
   - **If the SHA differs** (new snapshot available): fetches `KG_SOURCE_REPO`, stages under
     `/data/kg/staging` (materialize with the image's venv — nothing embeds; see "Two materialize
     paths" below for the `KG_MATERIALIZE_DIRECT` flag), writes the completion marker last, swaps
     by rename, and restarts the sidecar.
   - **If the SHA matches** (AII-495): dispatches a `kg-refresh` Claude runner job to ingest
     and push a new snapshot. Requires `RUNNER_CALLBACK_BASE_URL` and `RUNNER_TOKEN_SECRET`;
     without them the trigger returns `422 callback-unconfigured`. The stage advances from
     `ingest-running` to `snapshot-landed` when the runner reports back, then the local rail
     runs as above.
3. **The four gates run on the serving graph**: the sidecar answers; the vectors are present;
   a canary query returns non-empty with `degraded: false`; and the served age stamp is
   strictly newer than before the swap. Any failure reverts to the previous overlay and
   restarts again. `GET /api/kg/status` reports the outcome and the gate that fired.

`GET /api/kg/status` exposes a `stage` field with fine-grained lifecycle states:

| Stage | Meaning |
|---|---|
| `idle` | No refresh in progress |
| `checking` | Refresh triggered; comparing snapshot SHA against last recorded |
| `ingest-running` | Runner job dispatched; waiting for callback |
| `snapshot-landed` | Callback received; snapshot commit verified |
| `awaiting-decision` | A snapshot is held at the decision gate with its PR open. No run is in flight: the hold is `KgRepo` state (AII-1489). `currentRun.decisions` is `["accept", "cancel"]`, or `["cancel"]` when the hold is `acceptBlocked` |
| `staging` | Local rail running (fetch → materialize → swap) |
| `serving` | Rail succeeded; sidecar serving new graph |
| `reverted` | Gate failed; rolled back to previous overlay |
| `failed` | Terminal failure (ingest, snapshot verification, or staging) |

Stage is persisted to the DB so a restart mid-rail fails fast (stage → `failed`) rather than
blocking all future refreshes for the remainder of the 4-hour ingest TTL. A live process that
dispatched a runner and received no callback within the TTL self-heals at the next `POST
/api/kg/refresh` call.

### Decision gate (AII-1248)

Base refresh guards compare numeric logical-part counts against the envelope baseline from `KgRepo`, without git. Reports identify `baseline: KgRepo <at>`, `baseline: none`, or the customer clone SHA. Missing parts refuse; counts below 50% hold, as does any issue/comment shrink when issues were fetched. With no baseline the run has nothing stored to compare with, so the target database decides (AII-2639): the orchestrator counts the triples the database already serves and puts the number in the envelope, and a live run holds as `no-baseline` when that number is greater than 0. A database with no triples (count 0, or no count sent) is a genuine first load and publishes, so a new orchestrator needs no decision. A failed or skipped tracker team holds first, as `tracker-missing`; a failed non-tracker source holds as `source-failed`, and one that meets an existing hold keeps that hold's cause, appends its detail and blocks Accept. Failed or skipped teams have unknown served counts (-1), blocking accept for every base hold cause. Customer refreshes retain the cloned HEAD guard.

A snapshot shrink, a refresh that could not read tracker data, or a replacement with no baseline is
one decision inside the same run, not a failed run and a second ingest. The `held` state carries a
`cause`: `shrink` (a content-shrink rule fired), `tracker-missing` (`kg-tracker-data` reported
`fetched: false` while the cloned snapshot has `issue.nt` or `comment.nt`), `source-failed` (a
non-tracker source failed), or `no-baseline` (the database already holds triples and no earlier load
is stored). A `tracker-missing` PR body starts with a warning line naming the failed teams, and
`held.failedTeams` lists them. The KG Pipelines page shows `held.cause` and `held.failedTeams` in the
current-run card, and its `Why` line explains the cause.

A skipped (404, no mapping) or failed tracker team is judged by what the served snapshot already holds
(AII-1471). `kg-snapshot-push` counts that team's issues in the **cloned** `snapshot/parts/issue.nt`
(`git show <clonedRef>:…`, one `onto#trackerTeam "<team>"` literal per issue; the working tree's file is
already the reduced one). A dry run ends **completed with warnings** (`guardVerdict: "warnings"`, no push)
whenever the tracker is the only problem. A live run has two outcomes:

| A skipped or failed team has served issues | Outcome |
|---|---|
| yes | The PR opens and the run holds (`KG_SNAPSHOT_HELD`, cause `tracker-missing`) with `acceptBlocked: true` and `lostTeams: [{ team, servedIssues }]`: accepting would publish a graph without those issues. `status.decisions` is `["cancel"]`, and `decide({ action: "accept" })` answers a 409 `accept-blocked` and leaves the run at the gate. |
| no | The snapshot publishes through the normal gates with a warning in the PR body and `warnings` (the team names) on the outcome. |

A zero count is trusted only when every `trackerTeam` literal in the served `issue.nt` is a `sources.yml`
tracker key. A snapshot written before KGB-33 holds the identifier prefix (`"TOP"`) rather than the key
(`topia-mobile`), so with any other literal present a zero-count team is unknown (`servedIssues: -1`) and
counts as lost. A new team, where every literal matches a key, stays in the publish-with-warning row.

A third cause, `source-failed` (AII-1474), covers any `failed` entry in `sources` whose `kind` is not
`tracker` (`code_repo`, `secondary_repo`, `self`, `docs_site`, `ingest`). Since KGB-36 the ingest finishes
every source it can and exits 0, and it does not roll back a source that raised, so a failed source can
leave half-written triples in the graph. A live run opens the PR and holds with `acceptBlocked: true`
(`decisions: ["cancel"]`, Accept answers `accept-blocked`); the failed rows are in `held.sources` and the PR
body's warning names them. A dry run completes with `guardVerdict: "warnings"` and pushes nothing. A
`skipped` non-tracker source stays a warning. When a tracker-missing or shrink hold is already set, that
cause stays but Accept is blocked all the same.

A fetch that failed with no team named, and a shrink, still hold with both decisions offered. A `held`
state stored before `acceptBlocked` existed reads as unblocked.

When the runner's `report` is `failureCode: "KG_SNAPSHOT_HELD"` with a `snapshotPr`, `KgRefresh` ends
at a gate (`src/restate/kg-refresh-workflow.ts`). A held snapshot is a `KgRepo` record, not a suspended
run (AII-1489): nothing waits during the hold, so a deploy does not wait for a person and Restate never
replays a held journal on new code. The gate run:

1. Sends `FlyMachineProfile("kg-refresh").release({ dispatchId })`: the runner has finished, so the
   machine returns to the profile now.
2. **Calls** `KgRepo.hold` and awaits it (a call, not a send), so the hold is stored before the run ends and
   the `release` that `watch` sends afterwards always sees it. `KgRepo`'s exclusive handlers never call
   `KgRefresh` synchronously, so the call cannot deadlock. The stored hold is the original trigger and
   dispatch id, the report (snapshot PR, commit and branch, part table, `cause`, `failedTeams`,
   `acceptBlocked`, `lostTeams`, `sources`), the runner step table, and `decideBy` (now + 24 h).
3. **Then** writes the `dispatch_log` row `completed` / `awaiting_decision` (AII-1493), in a `ctx.run`, through a
   guarded write (`markJobAwaitingDecision`, `src/log.ts`) that lands only on a fresh `running` row, and only
   if `KgRepo.status` still shows the hold undecided. The hold comes first so a kill between the two leaves a
   hold with the row still `running`, which a decision closes, instead of an `awaiting_decision` row with no hold.
4. Returns an `awaiting_decision` outcome. It does not write `lastRefresh` or notify: the resumed run does both.
   A Stop that arrived after the report was taken (so no run is left to read it) is forwarded as a cancel
   through `KgRepo.decide`.

`KgRepo.hold` (exclusive, ingress-private) stores `held` and sends a delayed
`KgRepo.decide({ action: "timeout", triggerId })` at `decideBy`. **The lock stays while a hold exists:**
`release` for the held trigger does not clear `inFlight` while `held` is set, whether it arrives before or
after `hold` (a release that beat the hold cleared the marker, and `hold` takes the lock back), and a new
`trigger` answers `refresh-in-progress`. `KgRepo.status` carries the hold as `held` (`snapshotPr`,
`partTable`, `cause`, `failedTeams`, `acceptBlocked`, `lostTeams`, `sources`, `decideBy`; not the commit or
branch), which `get_kg_status` surfaces as `currentRun.held` with `step: "decision"`.

`KgRepo.decide` is the one decision door (exclusive, so two decisions never interleave). It takes
`{ action: "accept" | "cancel" | "timeout", actor?, triggerId?, reason? }`:

| Event | Answer / action |
| -- | -- |
| No hold, a hold already `decided`, or a `triggerId` that is not the current hold's | 409 `no-decision-open`; a `timeout` answers `null` and does nothing, so a timer from an older hold or one that fires after a decision never decides anything |
| `accept` on a blocked hold (`acceptBlocked`) | 409 `accept-blocked`; the hold stays open |
| `accept` | Marks the hold `decided` (it stays), calls `submit` with `resume: { hold, action: "accept", actor }`: the resumed run posts a `### Baseline` comment naming the actor, then runs the normal merge, delete-branch and fetch/stage/swap/verify gates |
| `cancel` | Marks the hold `decided`, resumes with `cancel`: closes the PR (gate `operator_cancelled`), closes the row, releases |
| `cancel` with `reason: "superseded_by_schedule"` | Same, with the PR closed under gate `superseded_by_schedule`; the run's classification stays `operator_cancelled` |
| `timeout` for the current hold (24 h, `KG_REFRESH_DECISION_TIMEOUT_MS`, fixed, no setting) | Resumes with `timeout`: closes the PR (gate `decision_timeout`), closes the row, releases |

**The hold lives until the run that acts on it ends (AII-1493).** `decide` does not clear `held`: it records
`decided: { action, triggerId }` on it, and `status` reports no open decisions (`held: null`) while `decided` is
set. `watch` tells `release` how the run ended: `ended: "returned"` when `attach` resolves (any outcome, a Restate
cancel included), `"killed"` when `attach` throws. The run's own `finally` sends no `ended`, read as `returned`.
For the resumed trigger, `release` does this:

| `ended` | Effect |
| -- | -- |
| `returned` (or absent) | Clears `held`, then `clearAndDrain` frees the lock and submits a queued dry-run, as before |
| `killed` | Clears `decided` (the hold is open again), puts the marker back on the hold's own trigger (lock kept) and arms a timeout at `decideBy` (delay 0 if past). The operator can decide again; a repeated kill repeats this |

`watch` reads the ended run's `KgRefresh.status` first. A run past its commit point (`committed`, AII-1296) counts as
`returned` even if killed: the snapshot PR may already be merged, so nothing reopens and there is no second merge.
A failed read errs the same way. A kill of the gate run itself leaves the hold, since `clearAndDrain` skips a held
trigger. The resumed run's first step takes the row back (`reopenHeldJob`): `completed` / `awaiting_decision`
becomes `running`, stamped `resumed`, a plain conditional write with none of `updateJobStatus`'s terminal side
effects. A row therefore reads `awaiting_decision` only while a hold is open and undecided. The stamp also
makes the gate's guarded write a no-op if it was parked while the decision was made. A killed resumed run leaves its
row `running`, like any other killed run; the next decision closes it once.

`decide` returns the resumed run's `triggerId`. `submit` replaces the `inFlight` marker with the resumed run's
and starts its `watch`, so the lock follows the new run, and a late `release` from the gate run (its marker no
longer matches) does nothing. `KgRefresh.run` with `resume` skips the dispatch and the runner wait. It rebuilds
the held PR and step table from the hold, uses the hold's dispatch id for the row, `lastRefresh` and the
notification (its own key is only the workflow key and `KgRepo` trigger id), and goes straight to the accept
note and `mergeAndRunGates`, or to `cleanupCancelled`, or to the timeout close. The commit point, `past-merge`,
the schedule supersede and `status` are the ordinary ones, because it is a normal `KgRefresh` run. The
workflow no longer has a `decide` handler.

The `decide_kg_refresh` tool (admin) calls `KgRepo.decide` with the caller's email as `actor`. It takes an
optional `triggerId`; the KG page passes the trigger of the hold it shows, so a stale page cannot decide a
newer hold, and a named hold that is gone answers `no-decision-open` without falling back. With no `triggerId`
and no hold open, `accept` answers `no-decision-open`, and `cancel` re-reads `KgRepo.status` and sends the
`cancel` signal to the run now in flight (the resumed run after an accept, answering `past-merge` once it is
past the commit point). If that signal answers 409 or 404 because the gate run stored its hold and ended in
between, it reads `KgRepo.status` once more and cancels a hold it finds through `KgRepo.decide`. A second accept answers `no-decision-open` (the hold is marked decided, not gone). The pipeline schedule
reads the hold from `KgRepo.status` (`busy`) and replaces its own held run with
`KgRepo.decide({ action: "cancel", triggerId, reason: "superseded_by_schedule" })`; after an accept there is no
hold, so the schedule never replaces a run a person accepted.

A Stop that lands near the gate goes through the same door. Once the gate run's `step` is `held`, the workflow
`cancel` handler also sends `KgRepo.decide({ action: "cancel", triggerId })`, and the run reads a Stop that arrived
earlier from its `cancel` promise right after `hold`. The tool's no-`triggerId` cancel does the same when
`KgRepo.status` shows a hold. A lost lock (`hold` answers `lock-lost`) is a workflow error, not a cancel.

A held dry-run never reaches the gate. Any other report takes the unchanged success or failure paths; a
`KG_SNAPSHOT_HELD` report with no `snapshotPr` takes the failure path.

**Deploy order (AII-1489).** Ship when no refresh is held: `get_kg_status` stage is not `awaiting-decision`. A
run held on the old code is a suspended `KgRefresh.run` with no `KgRepo` hold, and it cannot replay into the new
gate. A hold created by this code must be decided before a revert. After the deploy a hold costs the drain
nothing, and `decide_kg_refresh` still answers during a deploy hold, as every tool does. **Refresh graph
now** stays refused.

The page's Stop route sends the workflow's `cancel` and returns its answer. On 200 it writes nothing and destroys nothing (the workflow stops the machine and closes the row; the notice says "stop requested"). On 409 `no-refresh-in-flight` it stamps `failed` / `operator_cancelled` once, because no workflow will. Any other answer (`past-merge`, 503) is returned unchanged and the row is left alone. The route writes a refresh row only when no workflow will; the other writers are the workflow (`closeJobLog`, `cleanupCancelled`) and the reaper's max-age sweep (`src/reaper.ts`), which also writes `timed_out`.

**The start of the merge is the point of no return (AII-1296).** The merge cannot be undone (GitHub answers 405 on a merged PR), and a run that stopped after it would leave the repo snapshot and the served graph different. Two rules follow:

1. **Before the merge starts, a cancel stops the run.** An operator cancel closes the snapshot PR once the run owns it. On a clean, not-resumed customer run, a Restate cancel at the commit-point check leaves the snapshot PR and its branch open: the run has not yet taken ownership of that PR. A resumed accept already owns the held PR, so either kind of cancel before the merge still closes it. A Restate cancel of the `run` invocation (from the Restate UI or the admin API) does cleanup at each cancellation check, including the decision gate, through the same function as the `cancel` signal (`cleanupCancelled`): cancel the GitHub run and stop the machine while the runner has not yet reported, close the snapshot PR if the run owns it (`operator_cancelled`), run the failure path without a notification, and close the row. It logs `[KgRefresh] cancelled by Restate at step <step>`, and each step is best effort. At the gate the run has handed the hold to `KgRepo` and is about to end, so a cancel that landed during `close-row-held` or the `hold` call is seen by one cancel-arm race right after `hold` returns: the run then sends `KgRepo.decide { action: "cancel", triggerId }`, and the resumed run closes the PR and the row once. `run` sends the `KgRepo` and `FlyMachineProfile` releases from one `finally` on every exit except a suspension.
2. **After the merge starts, the run finishes.** The merge, the gates, `persist`, `close-row` and `outcome` run to the end. A `cancel` signal answers 409 `past-merge`, and the `decide_kg_refresh` tool passes that through as the error `past-merge` when its fallback cancel reaches a run past the merge (`KgRepo.decide { action: "cancel" }` itself answers `no-decision-open` when no hold is open), and a Restate cancel has no effect: the invocation ends `succeeded` and `lastRefresh` shows the result. A Restate-UI cancel cannot answer `past-merge`, because the admin API accepts every cancel.

How it works: `run` is registered with `explicitCancellation: true`, so Restate never throws at a pending await or interrupts a `ctx.run` step. The run sees a Restate cancel only where it races a cancel arm (`ctx.cancellation()`, passed to `awaitOwnedRun` as `cancelArm`, plus a 1 ms check before the dispatch and one at the commit point); the arm throws a 409 that reaches the outer catch and `cleanupCancelled("restate")`. The commit point is the start of `mergeAndRunGates`: the Restate cancel check runs before a clean, not-resumed customer run takes ownership of the report's snapshot PR. A resumed accept has already taken ownership before its baseline note. After the check and PR assignment, `run` resolves its own `cancel` promise with the reserved value `COMMITTED` (the `cancel` handler refuses it as a reason). The durable promise decides: the first of that write and an operator cancel wins. If the operator won, `run` reads the operator's reason and takes `cleanupCancelled("signal")`; nothing is merged. The operator's reason, `superseded_by_schedule` included, goes to the gate close. If `run` won, it records a durable `committed` state key, and the `cancel` handler reads that key first, then peeks `COMMITTED`, and answers `past-merge`. After this point nothing races the cancel arm.

| Cancelled while | Cleanup |
| -- | -- |
| `reserve` / `dispatch` (no run id) | row closed, released; no stop call |
| `await-progress` (GitHub run known) | run cancelled, row closed, released |
| `await-progress` (Fly) | machine stopped, row closed, released |
| held (a `KgRepo` record, no run) | `KgRepo.decide` cancel or timeout: a new run closes the PR and the row and releases |
| clean, not-resumed customer report, Restate cancel at the commit-point check | PR and branch left open, row `operator_cancelled`, released; no merge |
| clean customer report, operator cancel wins the commit-point promise write | PR closed and branch deleted, row `operator_cancelled`, released; no merge |
| accepted, before the merge starts (including a Restate cancel during the baseline note) | PR closed, row `operator_cancelled`, released; no merge |
| `merge` / gates and after | no cleanup: the run finishes; the cancel answers `past-merge` |

The journal shape changed in AII-1296 (the cancel arm in the races, the pre-dispatch and commit-point sleeps, the commit resolve), so deploy and revert only with no refresh in flight.


### Dry run (AII-632)

The admin dry run is removed: `trigger_kg_refresh` and `POST /api/kg/refresh` refuse `dryRun: true`
with `option-removed` (a held run at the decision gate is the preview). The only dry run left is the
KG-repo PR check below: the same runner job with the push skipped, so every guard in
`kg-snapshot-push` still runs against the freshly ingested snapshot but nothing is committed or
pushed. `servedStamp` and `current/` never change, and `stage` is restored to whatever it held before
the dispatch. A dry-run and a real run of the same KG head print the same part table. A dry-run never
writes `lastRefresh` (it reports through the PR check's sticky comment instead). A guard refusal on a
real (non-dry-run) refresh carries `lastRefresh.partTable` and a part-naming `detail` on
`get_kg_status` (AII-638) — only a real success omits `guardVerdict`/`partTable`, since it reports a
snapshot commit instead.

The dry run tests the PR's `snapshot/` data. It uses the PR's `sources.yml` only when the orchestrator
has no stored sources document; when one is stored, the scope step replaces the workspace file. It
does not test the PR's code (`kg_ingest/`, `kg_query/`, or `ontology/`): in customer mode the ingest
step supplies those from the runner image. A custom image without `/opt/kg-base` falls back to the
repository's code, but that case does not restore the check.

**Redeploy remains the path for code, not data** — a change that touches the sidecar's code rather
than its data ships by deploy, and the image build reads whatever snapshot is on the KG repo's default
branch at that moment (the rail keeps it current):

1. **Refresh the data first if it must be current** — `POST /api/kg/refresh`, wait for `serving`.
2. **Self-deploy** — `POST /api/deploy` with an admin session token. Expect `202`, or `409` if one is
   already running. Never a plain `fly deploy`; see [deployment.md](deployment.md#deploy-paths).
3. **Verify live.** Non-empty results, `degraded: false`, and an age stamp equal to the served stamp
   from step 1. Check `kgDegraded` on `GET /` as well — a lexical-only image answers queries and looks
   healthy.

An orchestrator that predates the rail (the route answers 404) is upgraded, not worked around: the
laptop ingest-and-push path is retired (AII-593), and `snapshot/` on the default branch is written by
the rail alone.

Steps 5 to 7 exist entirely because of the monolith. In a two-service design the data would be
reloadable on its own; here it rides a release, so the release has to be sequenced and verified.

### PR check (AII-633)

A PR that touches `sources.yml` or `snapshot/**` on the bound KG source repo (`kg.sourceRepo` in the
`get_project_binding` answer), or whose head branch matches `kg-upstream/*` or `sync/upstream-*` (an
upstream merge, guard-relevant regardless of which files it happens to touch), gets the same dry run
described above run against the PR's head instead of the default branch: the webhook (`opened` /
`synchronize`) dispatches
`trigger({ dryRun: true, ref: <head branch>, report })`, which runs `kg-snapshot-push`'s guards
without committing or pushing.

A PR on the base template repo (Settings → KG Refresh · "Base template repo", seeded once from
`KG_BASE_REPO`) is **skipped**: the webhook answers `{ ignored: true, reason: "base_repo_pr" }`, enqueues
nothing, and posts no status or comment. The dry run dispatches the source repo's workflow at the PR's
head branch, and that branch exists only in the base repo, so the dispatch can never succeed. Base
changes get their dry run one step later, on the source repo's upstream-merge PR (`kg-upstream/*`,
`sync/upstream-*`). A repo configured as both source and base is treated as the source. A rejected
dispatch ends the run `dispatch_rejected` with `dispatch was rejected: <reason>`, and that text
reaches the sticky comment and the commit status description.

A PR that changes nothing guard-relevant — docs, or code such as `kg_ingest/` or `ontology/` — gets no
dispatch at all.

The verdict always lands as a sticky PR comment headed `## kg-refresh dry-run — <sha>`, updated in
place (not duplicated) on every subsequent push, carrying the per-part line-count table
the runner prints. A `kg-refresh/dry-run` **commit status** is set alongside
it, but only when the GitHub App has been granted `statuses: write` on the PR's repo — see "Manual
step" below. Losing that grant degrades the check to comment-only; it never blocks the dispatch or
the PR.

A refused tracker-file shrink fails the commit status and the comment says so. There is no PR label that accepts it: a shrink is accepted at the decision gate of the refresh that runs after the PR merges, so the dry-run never decides on the baseline.

The PR check is a commit status and its sticky comment on the PR's own head SHA, posted by the workflow's
`dry-run-report` step; nothing is stored or read back, so each report carries only that PR's own verdict
(AII-636, AII-977). `forgetPr` on PR close drops any held head. The old `kg_refresh_dry_run_outcomes`
settings row is deleted at boot. `KgRepo.recordDryRunOutcome` is a no-op kept until 2026-11-13 for the
send that a dry-run workflow in flight at deploy has journaled. The webhook keeps no sha dedup: the delivery id is
the `enqueueDryRun` idempotency key, and the object keeps one `sha:<repo>#<pr>` state key holding the
last head sha it accepted for the PR — a second event for that sha (any delivery id) returns
`{ duplicate: true }`, neither submitting nor queuing, and the webhook answers 200. `forgetPr` clears the key. A PR dry-run queued behind a
running refresh is held in the `KgRepo` object's `pending` state and submitted by its `release`
handler when the in-flight refresh lets go — a real refresh, a failure, a revert, or a stale marker
clearing all release it.

**Manual step — granting the status.** The commit status needs the GitHub App to hold the
**Commit statuses: Read and write** repository permission. GitHub App permissions live on the App
itself, not on individual repositories, and a permission change takes effect only after the
installation accepts it — so this is two clicks by an org owner, not a per-repo grant:

1. Open the App's permissions page (for an org-owned App:
   `https://github.com/organizations/<org>/settings/apps/<app-slug>/permissions`; for the testing
   orchestrator that is `ai-implement-orchestrator-bot` under `BuildDownAI`). Under *Repository
   permissions* set **Commit statuses** to **Read and write** and save.
2. Open the installation (`https://github.com/organizations/<org>/settings/installations/<id>`,
   listed by `gh api orgs/<org>/installations`) and accept the requested permission update.
3. Confirm both KG repos are covered by the installation's repository selection ("All
   repositories", or both selected), then check `get_tenant_health`: the two `statuses:write`
   preflight rows read `status: 200` with no `hint`. From a shell:
   `gh api orgs/<org>/installations --jq '.installations[] | select(.app_slug=="<app-slug>") | .permissions.statuses'`
   prints `write`.

This is not requestable through code, and there is no way to detect the gap from inside the PR
itself. Until granted, the sticky comment is the only signal; nothing errors or blocks in the
meantime. The preflight's `statuses:write` rows probe this grant on the KG source repo, which the
webhook posts to, and on whichever repo is configured as "Base template repo" (see the note on the
two "base repo" notions below), not sources.yml's `base_repo:`. The webhook skips PRs on the base
repo (see above), so the base row is advisory only and kept for settings that read it. The
"Base template repo" field is seeded once from `KG_BASE_REPO` on first boot; a deployment that
never set that variable has an empty field and must set it by hand under Settings → KG Refresh
(the preflight then falls back to sources.yml's `base_repo:` for its probe until it is set).

**Manual step — making the check required.** Setting `statuses: write` only lets the status *appear*;
by itself it is advisory and a PR can be merged straight through it regardless of the guard's verdict.
The ticket's "required check" only exists once a repo admin adds `kg-refresh/dry-run` as a required
context in that repo's branch protection settings (Settings → Branches → Branch protection rule →
"Require status checks to pass" → add `kg-refresh/dry-run`), on the KG source repo. The base
template repo gets no `kg-refresh/dry-run` status, since the webhook skips its PRs. Nothing in this codebase calls GitHub's branch-protection API to do this automatically
— it stays a one-time, per-repo manual step alongside the App's **Commit statuses: Read and write** permission (`statuses: write` in API terms) described above. Until that step is
done on a given repo, `kg-refresh/dry-run` is informational only there, no matter how the guard votes.

**Two notions of "base repo."** The "Base template repo" Settings field (`kgBaseRepo`, seeded once
from `KG_BASE_REPO`) is what this webhook check uses to decide whether an incoming PR's repository
should be treated as a base-template PR — a global, admin-configured value. It is a distinct thing
from sources.yml's own `base_repo:` field, which the advisory `base:drift` preflight row (AII-598)
reads to compare a derivative KG repo against its template. The two should normally agree, but they
are read from different places and are not reconciled automatically; a `statuses:write` preflight row
for the base repo reflects the Settings value, while `base:drift` reflects sources.yml's.

### Scope contract

The orchestrator's stored Sources document is the source of truth for refreshes in
both customer and base modes. Edit it under `/admin#kg-pipelines` → **Sources**.
On each refresh, `kg-scope-reconcile` replaces the workspace `sources.yml` with
this document before applying mapped scope. The repository file is a generated
copy; hand edits there are lost on the next refresh. Base mode also applies the
orchestrator's graph identity and retains the template's `knowledge_graph` map
when the document omits it. Without a stored document, reconciliation uses the
existing workspace file.

The orchestrator's project mappings supply additional scope. The
`kg-scope-reconcile` pipeline step (`src/pipeline/steps/kg-scope-reconcile.ts`,
[docs/issueless-runs.md](issueless-runs.md) §5 "Scope endpoint") runs on every
refresh, on the refresh branch, before ingest: it fetches the mapping set from
`POST /api/runner/kg-scope` and additively maintains the manifest. Each mapped
repo not already `code_repo` or an existing `secondary_repos` entry is added as a
secondary (the KG repo itself is skipped because it self-ingests), and each
mapped team not already present is added to `trackers`. Scope additions never
remove entries or change `docs_sites` or `code_repo`'s `docs_url`. Maintain those
fields in the stored Sources document, or in the repository file when no document
is stored. To remove a repo or team, remove its mapping and prune it from that
source document. With a stored document, mapped additions are written to the
generated copy but are not reported as new scope additions. Without a stored
document, a refresh with nothing to add logs `scope in sync` and leaves the file
byte-for-byte unchanged.

### Where to watch a refresh

`/admin#kg-pipelines` (admin only) shows one Knowledge graph card above a table of kg-refresh runs, which
is the dispatch log filtered to `phase: kg-refresh`, with Logs and Stop on each row (rows are reference
only; they carry no decision buttons). The card renders `GET /api/kg/status` and shows the one current run:

| `currentRun` | Card shows |
|---|---|
| `null` | The served stamp, the last outcome line, **Refresh graph now** |
| set, no open decision | "Run in flight: <step>" and **Cancel** |
| set, `accept` open (`awaiting-decision`) | "Held for a decision until <decideBy>", the part table (part / previous / new / delta), a link to the held PR, **Accept new baseline & refresh** and **Cancel** |

Both decision buttons ask `confirm()` and post `{ args: { action, triggerId } }` to `/api/tools/decide_kg_refresh`
when a hold is shown (`triggerId` is that hold's), so a decision acts only on that hold; a
`no-decision-open` answer (the hold is gone or replaced) is shown in the page's message box. If the status call fails the card is hidden
and offers no action. The same runs also appear on the Pipelines page with the `kg` badge, because that
page is the complete dispatch log. Deployments keeps only the deploy-side signals: the drain tile counts an
in-flight KG ingest run (a held refresh is not one: it is `KgRepo` state plus a delayed `decide` message, so it does
not hold a deploy, `waitForQuiet` ignores its `completed` / `awaiting_decision` row, and the endpoint drain does not
count the scheduled timer), and a release whose sidecar does not serve records "Released, but the knowledge
graph is not serving".

## Refresh rail implementation (AII-426, AII-495)

[AII-426](https://linear.app/eudoxus/issue/AII-426) shipped the local refresh rail; the "Planned"
tracking issue was [AII-424](https://linear.app/eudoxus/issue/AII-424). AII-495 extended it with
runner dispatch for the ingest step. The six children (KGB-9, KGB-10, KGA-3, KGA-4, AII-425,
AII-426) are all landed. The redeploy path remains for code changes or sidecar updates.


```mermaid
flowchart TD
    subgraph CODE["CODE — deploy (same shape, safer build)"]
        C1["deploy hold · drain"] --> C2["rebuild — the image COPIES committed vectors:<br/>nothing embeds, no OOM path"]
        C2 --> C3["machine replaced"]
        C3 --> C4["boot: Node SUPERVISES the sidecar<br/>(owned child, testable)"]
    end

    subgraph DATA["DATA — refresh (new; rides no release)"]
        D1["POST /api/kg/refresh<br/>(admin session; refused while a deploy holds)"]
        D1 --> D2["fetch KG_SOURCE_REPO<br/>(read-only single-repo token)"]
        D2 --> D3["stage /data/kg/staging → materialize, no embed<br/>completion marker written LAST"]
        D3 --> D4["atomic rename:<br/>current → previous · staging → current"]
        D4 --> D5["restart sidecar<br/>(seconds; only /mcp blinks — dispatch untouched)"]
        D5 --> G{"4 gates on the SERVING graph:<br/>answers · vectors stamp-matched ·<br/>canary non-empty · stamp newer"}
        G -->|pass| P["refresh done — age stamp moved"]
        G -->|fail| F["revert to previous · restart · report the gate"]
    end

    S["SERVING RULE — where the two paths meet:<br/>the sidecar serves /data/kg/current when valid (marker present), else the baked copy.<br/>delete /data/kg + restart = full rollback"]
    CODE -.-> S
    DATA -.-> S
```

### What changes, and what deliberately does not

- **The image keeps baking a graph.** The runtime copy at `/data/kg/current` is an overlay the
  sidecar prefers when present. Deleting it and restarting returns the orchestrator to exactly
  the behaviour this doc describes — that is the rollback path.
- **"A data refresh is a code deploy" stops being true.** A refresh restarts only the sidecar:
  no deploy hold, no dispatch pause, no drain. `/mcp` blinks for a few seconds — already a
  non-fatal condition.
- **"A code deploy is a data refresh" stays true.** The build still clones the configured KG
  source repository's default branch unpinned, so a release still re-materializes the graph.
  The overlay then wins over whatever the release baked. The refresh fetches that same
  configured repository (`KG_SOURCE_REPO`), never a hard-coded slug.
- **The embeddings become a committed artifact** (`snapshot/embeddings.npz`, written with
  `np.savez_compressed`), because the serving machine can never compute them — KGB-8's OOM is
  the proof. The graph stays derived; only the vectors ship. Measured 2026-08-21 at ~21k quads:
  12.0 MB uncompressed (7.0 MB of it fixed-width-column zero-padding), 2.5 MB compressed.
  Peak refresh footprint on disk is ~75 MB against the 3 GB volume of a new orchestrator — about fortyfold headroom. Resident
  memory is the tighter budget: the rail's materialize runs as a second Python process beside the
  serving sidecar, and at ~31.6k quads it reached 271 MB RSS — which is what the 512 MB machine
  could not hold on 2026-09-08.

### Two materialize paths (AII-599)

The materialize-direct setting (seeded by `KG_MATERIALIZE_DIRECT=true` on first boot) switches the refresh rail to the base repo's low-memory `--direct`
path (KGB-15, base PR #34). Before materializing, the rail removes the fetched
`kg_ingest/` and copies `/app/kg/kg_ingest` in its place, using the image’s base
code even for a data-only customer repository. It retains the fetched working
directory, `PYTHONPATH`, command arguments, and the image’s venv, so `snapshot/`
and `out/` remain beside the code. If image ingest code is absent (local development),
the fetched ingest directory is left intact. An incompatible image venv fails
staging and the rail reverts safely, as with any other staging failure.

| | Off (default) — rdflib | On — `--direct` |
|---|---|---|
| Materialize command | `python -m kg_ingest.materialize` | `python -m kg_ingest.materialize --direct` |
| What it does | Parses `snapshot/parts/*.nt` with rdflib, re-serializes to `out/graph.trig` | Copies `snapshot/parts/*.nt` to `out/parts/` — no rdflib re-serialization |
| Staged as | `stagingDir/graph.trig` | `stagingDir/parts/` |
| Served with | `KG_BACKEND` unset (start.sh's own `rdflib` default) | `KG_BACKEND=nt_parts`, `KG_PARTS_DIR=<current>/parts` |
| Peak refresh RSS (31k triples) | ~99 MB | ~29 MB |

The sidecar derives which backend to serve from what is actually staged on disk (a `parts/`
directory next to the completion marker), not from re-reading the flag — `kg-sidecar.ts` is
spawned fresh on every `restart()`, so this keeps a `current/` overlay self-describing even if the
flag changes between refreshes. With the direct path, the refresh process's own footprint drops
low enough that serving and refreshing together fit comfortably inside the 512 MB the machine
could not hold on 2026-09-08 with the rdflib path (see the Failure history table) — the 1 GB
figure above remains the committed setting, but the direct path is what would let that incident's
fix be reverted instead of the memory bump.

**The flag is a seed-once setting (AII-602, AII-1109).** `KG_MATERIALIZE_DIRECT` is read only at
boot by `seedSettingsFromEnv()`, from its `SEED_ONCE_SETTINGS` entry (`src/seed-once-settings.ts`), which writes the `settings` row
when none exists and is inert afterward. `getKgMaterializeDirect()` / `setKgMaterializeDirect()`
resolve the stored row, else `false` (rdflib); the env var is never consulted at runtime. `materializeDirectEnabled()` in `src/kg-refresh.ts`
reads the resolved setting rather than `process.env` directly. The Knowledge Graph Pipelines page
(`/admin#kg-pipelines`) exposes a `Materialize: rdflib | direct` control next to "Refresh graph
now" — `GET`/`POST /api/kg/materialize-mode` — that flips the DB row, which is the only
runtime control. The toggle only affects the *next*
refresh, not whatever the sidecar is currently serving — `GET /api/kg/status` and the `get_kg_status`
MCP tool both report the resolved setting as `materialize: "rdflib" | "direct"` for observability.

### Per-source results (AII-1470)

A refresh reports one result per source: `source`, `kind`, `status` (`success` / `skipped` /
`failed`), `reason`, and `counts`. The type and the defensive parser are in `src/kg-source-results.ts`.
Two steps supply the rows and `kg-snapshot-push` merges them:

| Part | Produced by | Rows |
|---|---|---|
| Tracker | `kg-tracker-data` output `teamResults` | one `tracker:<team>` row per team in `sources.yml`: `success` with `counts.issues`, `skipped` (reason `no mapping`, a 404), or `failed` (reason the HTTP status or `error: …`). With no teams at all, one `skipped` row, reason `no trackers in sources.yml`. A 401/403 aborts the step, so those teams have no row |
| Ingest | `kg-ingest` output `sourceResults`, read from `ai-output/source-results.json` | code repo, secondary repos, self-ingest, docs sites. The file is written by the KG repo's ingest and is optional: when it is absent or unparseable the output is `[]` (one log line) and malformed entries are dropped |

For the same `source`, the tracker row wins, because the tracker step is the only place that saw the
fetch. The merged list is `sources` in the `kg-snapshot-push` output and in `KgSnapshotHeldError`. It is
rendered as the "Sources" table in the refresh report (the PR body, or the dry-run log), and travels
the way `failedTeams` does: `kg-refresh-run.ts` → `postRunnerResult` → `runner-callback.ts` →
`KgRefresh.report`. The workflow stores it on the outcome and returns it on `status` (`sources`), and on
`status.held.sources` while the run waits at the decision gate. Only success, dry-run, and held reports
carry it; other failures send none. A runner that predates the field sends none and reads as `[]`.

### Held-verdict plumbing (AII-1253, AII-1264)

The run envelope carries the guard-related dry-run flag, `kgDryRun`, and it is set only by the KG-repo PR
check: `buildKgRefreshRunConfig` writes `kgDryRun: true` (the pattern `kgSourceRepo` and
`kgSourceRef` follow), and `resolveKgRefreshInputs` in `kg-refresh-run.ts` decodes it, OR'd with the
`AI_IMPLEMENT_KG_DRY_RUN` env var so the dev harness's `--phase kg-refresh` path (which sets the env
var directly, with no envelope) keeps working. `pipeline-loader.ts` forwards it into
`kg-snapshot-push`'s `dryRun` input. There is no trigger-time accept: the envelope has no
`kgAcceptNewBaseline` or `kgBaselineActor`, `trigger_kg_refresh` and `POST /api/kg/refresh` refuse
`dryRun: true` and `acceptNewBaseline: true` with `option-removed`, and a decoder drops those keys from
an envelope written by an older orchestrator. The `KgRefresh` and `KgRepo.trigger` options schema still
tolerates `acceptNewBaseline` (optional, ignored) for inputs queued or journaled before the removal.
An accept travels in `KgRepo.decide`, whose `actor` the resumed run's PR note and log line name.

`kg-snapshot-push.ts` returns `guardVerdict` and `partTable` in its step output on the success path and,
via `KgSnapshotTrackerRegressionError.partTable`, on a hard guard refusal. The runner's callback body
carries both back (`RunnerResultBody.guardVerdict` / `.partTable`), and `handleRunnerResult` forwards them
to the workflow. A held error also carries `cause` and `failedTeams`, which travel the same way into the
`held` state. Guard 0b's regressions split into two classes:

| Case | Push and PR | Report |
|---|---|---|
| No regression | yes | success |
| Hard regression (a part missing), with or without soft | no | failure `KG_SNAPSHOT_TRACKER_REGRESSION`, `guardVerdict: "refused"`, part table, no `snapshot*` fields |
| A file under `snapshot/` over 95 MB (size check, runs before guard 0, so a dry run reports it too) | no | failure `KG_SNAPSHOT_FILE_TOO_LARGE`, no commit or push |
| Soft only (zero-shrink or 50% rule) | yes | failure `KG_SNAPSHOT_HELD`, `guardVerdict: "held"`, part table, `snapshotPr`/`snapshotCommit`/`snapshotBranch` |
| Guard 0 (tracker fetch failed, tracker part in the clone), real run | yes | failure `KG_SNAPSHOT_HELD`, `cause: "tracker-missing"`, `failedTeams`, part table; a missing or smaller `issue.nt` / `comment.nt` is held, any other missing part is hard |
| Dry run (PR check), tracker data only: skipped or failed teams, missing tracker parts | no | completes with warnings (`guardVerdict: "warnings"`), never `held`; the report carries the guard table, the Sources table and the warnings |
| Dry run (PR check), hard regression, or a soft shrink that tracker data does not explain (non-tracker zero-shrink or 50% rule, a tracker-file shrink no lost team explains) | no | failure `KG_SNAPSHOT_TRACKER_REGRESSION`, `guardVerdict: "refused"`, part table |

A held run commits, pushes `kg-refresh/<stamp>` and opens the PR (body: `Guard verdict: held — a shrink
waits for an operator decision`; for `tracker-missing`, the body starts with a `⚠️` line naming the
failed teams), then throws `KgSnapshotHeldError`. It is never reported as `success`;
`KgRefresh` stops at the [decision gate](#decision-gate-aii-1248) on it.

A PR-check dry run takes the workflow's dry-run branch: it never writes `lastRefresh`, never reaches the
gate, and reports through the PR check's sticky comment and commit status. `servedStamp` and `current/`
never change. A guard refusal on a real refresh carries `lastRefresh.partTable` and a part-naming
`detail` on `get_kg_status` (AII-638).

### The `index.ts` budget

Full separation from `index.ts` is not achievable, because reuse forbids it: admin auth reaches
a route only through `handleAdminRequest` → `AdminDeps` → `index.ts`, and an endpoint anywhere
else would mean a new public surface and a new credential. The design is therefore a budget,
not an absence — `index.ts` gains exactly **one config field, one supervisor construction, one
`main()` lifecycle hook, and one `AdminDeps` entry**. All logic lives in injected-dependency
modules (`src/kg-sidecar.ts`, `src/kg-refresh.ts`), built as injected-dependency factories from
the start. No new top-level function, no new route branch.

### Invariants the refresh must hold

- **Atomic overlay.** `current` is only ever created by a rename of a fully staged directory
  whose completion marker was written last. Boot ignores a `current` without the marker, so a
  crash mid-stage can never mask the baked fallback.
- **Respect the deploy hold.** A manual refresh refuses while a deploy holds; an automatic mode,
  when it lands, rides the existing poll loop the way the availability passenger does — never
  its own timer, because the hold is only observed from that loop.
- **Four gates, after the restart** — sidecar answers; vectors present and stamp-matched;
  canary query non-empty and `degraded: false`; served age stamp strictly newer. Validating the
  serving graph rather than a staged copy keeps memory at one graph. Any gate failing reverts
  to `previous` and restarts again.
- **Signals are the supervisor's problem.** Once Node spawns the sidecar instead of the shell
  `exec` chain, the orchestrator owns forwarding, reaping, and a bounded kill — a child must
  never outlive shutdown or block it.

## kg-refresh run kind

In customer (local) mode, refresh prefers the KG code baked into the runner image at
`/opt/kg-base`. It removes and replaces only `kg_ingest/`, `kg_query/`, and `ontology/`
in the cloned workspace, then runs `/opt/kg-base/.venv/bin/python` with that workspace
as the current directory. No virtual environment or pip installation runs; embeddings
remain enabled. The CLI resolves data paths beside its code, so output and snapshot
stay in the customer clone. Root inputs (`docs/`, `learnings/`, `README.md`,
`sources.yml`, and `snapshot/`) are never copied from the image. The step logs
`[kg-ingest] KG code: /opt/kg-base @ <commit>` using the image's `.base-commit`.
For a custom runner image without `/opt/kg-base/kg_ingest`, refresh falls back to
workspace `kg_ingest/`, creates the workspace venv and installs `requirements.txt`
as before, logging `[kg-ingest] KG code: workspace`. If neither has code, it fails
with `KgIngestError`. Base mode continues to run in `/opt/kg-base` with its baked
venv and `--no-embed`.

AII-493 adds a `kg-refresh` runner pipeline. The ingest runs as a **deterministic pipeline step**
(`src/pipeline/steps/kg-ingest.ts`): `kg-ingest` spawns `python -m kg_ingest refresh` as a
subprocess, streams its output, and on success writes `ai-output/kg-stats.json` from CLI-emitted
stats or a fallback `.nt` line count. No agent runs after it: the step's echoed counters and
`ai-output/kg-ingest.log` (AII-581) are the run's report, and `kg-snapshot-push` is the guard. The
report step that once followed was removed on 2026-09-08 after it re-ran the ingest by hand and
deleted `snapshot/parts/pr.nt`. AII-494 adds the two
runner-callback endpoints that give this run kind its privileged access without ever vending a
long-lived credential to the runner. AII-495 wires `POST /api/kg/refresh` to dispatch the runner
when the source repo has no newer snapshot: the orchestrator mints a run token, encodes a
`RunConfigV1` with `runnerPhase: "kg-refresh"`, and dispatches via Fly Machines or local Docker. A KG refresh goes to Fly Machines in every runner mode except `local` (local Docker); with no Fly sessions app configured the dispatch step fails and the run ends `dispatch_rejected` (the GitHub Actions fallback is AII-1110). The machine size comes from the `FlyMachineProfile` object under key `kg-refresh`, which the `KgRefresh` workflow reads once, journaled, before its `dispatch` step, so a replay reuses the same size. The default is 2 performance CPUs / 8192 MB; an admin changes it with `set_fly_machine_profile` or from the KG Pipelines page (the same `kg-refresh` profile), and `get_kg_status` reports it as `flyMachine` (`{ ...config, source }`, `source` `profile` or `default`). The mapping's `machineCpus` / `machineMemoryMb` size issue runs only, not a KG run.
On Fly Machines and local Docker the runner is now **served** (AII-2532): the launch carries the
Restate sidecar's identity key, the dispatch result keeps `serve: true`, and `KgRefresh` calls
`Runner_<dispatchId>.run`. The call's return body is the report; its steps arrive at the workflow's
`step` handler. `endServedRunner` stops the kept machine on every exit that had a runner (a Fly
machine is stopped, never destroyed) and removes the deployment before
`FlyMachineProfile.release`, which scrubs the stopped machine and stamps `durable_until`. A GitHub
Actions refresh, and a knowledge graph repository that pins its own runner image, still call
`POST /api/runner/result`; that path routes to `onRunnerComplete` in `src/kg-refresh.ts`. If a
`snapshotCommit` SHA is included, the orchestrator verifies the commit is visible via the GitHub API
(one retry for git-cache lag) before starting the local staging rail.

The tracker-data callback endpoint requires a `kg-refresh`-phase progress token (multi-use, `consume: false`);
any other phase or a missing/invalid token receives `403 Unauthorized` with no distinguishing body.
The orchestrator performs all external writes with its own credentials; the runner receives only the
requested data.

**Code-repo in the workspace (AII-564, child 1).** Both run tokens for a kg-refresh dispatch are minted with the team key of the KG source repo's own project mapping (the mapping whose `owner/repo` equals `kgSourceRepo`), so the dependency-token endpoint can locate that mapping and check its `dependencyTokenScope` setting; in base mode they carry the team key of the picked project, and the endpoint vends to a `kg-refresh` run token without checking that setting. In base mode, or if the customer mapping has `dependencyTokenScope = "installation"`, the endpoint vends the token and the envelope activates
the `dependency-auth` step, which mints an installation-wide `contents: read` token and installs
it as a git credential helper (the existing dependency-auth mechanism — no new token kind). A
`clone-code-repo` step (type: `clone`) then reads the `code_repo: owner/repo` field from
`sources.yml` in the KG workspace and clones it with `--depth 1` into `code-repo/` alongside the
KG workspace. The step is registered by type (`clone`) so the runner resolves it via the standard
`cloneStep` — no separate registration. If `dependency-auth` did not acquire a token (absent
callback URL, local run, or fetch failure), `clone-code-repo` is skipped gracefully and the ingest
proceeds without the code repo rather than aborting the pipeline. When the clone succeeds, the
`kg-ingest` step passes `--code-repo <path>` to `python -m kg_ingest refresh`, giving the ingest
access to git history, commits, PRs, and files from the implementation repo. If `sources.yml`
contains no `code_repo` field, the step is also skipped silently. The dev-harness `--phase kg-refresh`
run (`docs/issueless-runs.md` § 10) exercises the same clone steps locally against the operator's
GitHub token; it never pushes.

| Endpoint | Method | Purpose |
|---|---|---|
| `/api/runner/kg-tracker-data` | POST | Returns one paginated page (50 issues) of the run's team's issues — Linear or Jira, whichever the mapping uses — including comments and each issue's `createdAt` (UTC ISO-8601, or `null` when the tracker gave no usable date). The orchestrator performs the read through `TrackerExport`; no tracker credential ever leaves the orchestrator. |
| `/api/runner/kg-pr-cache` | GET, PUT | GET returns the stored pull request cache (`application/gzip`), or 404 when there is none. PUT replaces it (64 MB limit; a partial or oversized body never replaces the stored copy). Both require a `kg-refresh` progress token and serve base mode and KG-repo mode alike. |

The pull request cache lives at `/data/kg/pr-cache.json.gz`, outside the per-dispatch `stardog/` directory the `KgRefresh` workflow removes when a run ends. The `kg-ingest` step downloads it before `python -m kg_ingest refresh` and uploads `ai-output/pr-cache.json.gz` back after the ingest, whatever the exit code, so the next refresh fetches details only for pull requests that changed. The file is safe to delete: the next refresh then fetches every pull request's details once and rewrites the cache. Delete it before rolling the runner image back to a KGB CLI that predates `--pr-cache`, since that CLI rejects the flag.

The snapshot push step (`src/pipeline/steps/kg-snapshot-push.ts`) calls `refreshRunnerGithubCredentials`
immediately before the push — the same pattern as `push.ts`. In Fly/local-docker mode this re-mints
a fresh token via the machine nonce; in GHA mode it exchanges the run's single-use publication
credential (`getPublicationCredential()`, dispatched as `run_publication_token`) for a fresh token, so an
ingest that outlasts the ~1 h dispatch-time `GITHUB_TOKEN` still pushes. No earlier kg-refresh step
exchanges that credential, and a dry run returns before reading it. The push, PR open and PR comment all
use the refreshed token.

**Snapshot push contract — content-based, not flag-based.** `kg-snapshot-push` judges the
snapshot by comparing the working tree's `snapshot/parts/*.nt` line counts against the cloned
HEAD before committing. The push is refused with `KG_SNAPSHOT_TRACKER_REGRESSION` if any of the
following hold. Rules apply per **logical part**: a piece `<part>.<NN>.nt` (a part the KGB
export split to stay under GitHub's file limit) counts toward `<part>.nt`, and line counts are
summed over the pieces on both sides, so a part that changes from one file to several pieces, or
back, is not "missing". The part table lists logical parts. The tracker rules and the lost-team
count read every `issue` / `comment` piece.

| Rule | Condition |
|---|---|
| Missing part | A part file present in the previous snapshot is absent from the working tree. Hard, except `issue.nt` / `comment.nt` when tracker data is missing (`fetched=false`), which hold |
| General shrink | Any part file's line count is below `PART_SHRINK_THRESHOLD` (50 %) of its previous count |
| `issue.nt` / `comment.nt` zero-shrink | `issue.nt` or `comment.nt` shrinks by any amount when the `kg-tracker-data` step reported a non-zero `issueCount` |

The general-shrink and zero-shrink rules hold the run at the decision gate rather than failing it.
So does `fetched=false` with tracker parts in the cloned snapshot (cause `tracker-missing`): there a
missing or smaller `issue.nt` / `comment.nt` counts as held too. Any other missing part, and a
missing tracker part when `fetched=true`, stays a hard refusal, since a part that vanishes for
another reason is an ingest defect and holding it would invite an operator to accept a broken graph.
A dry run pushes nothing and has no PR to hold, so a tracker-data problem alone (skipped or failed
teams, missing tracker parts) completes it with warnings. A hard regression, or a soft shrink that
tracker data does not explain (a non-tracker zero-shrink or 50% rule, a tracker-file shrink no lost
team explains), still refuses it with `KG_SNAPSHOT_TRACKER_REGRESSION`. See
[Held-verdict plumbing](#held-verdict-plumbing-aii-1253-aii-1264).

For a shrink, an intentional change in what the ingest emits (a base-repo classification change, for
example) also shrinks these files, and the guard cannot tell that from data loss on its own, so an
operator decides.

**Size check (`KG_SNAPSHOT_FILE_TOO_LARGE`).** Before any guard, and before the dry-run exit, the step
scans every file under `snapshot/` (parts, `embeddings.npz`, anything nested). A file over 95 MB (a
margin under GitHub's 100 MB per-file limit) fails the run with `KG_SNAPSHOT_FILE_TOO_LARGE`, the
message naming each file and its size and telling the operator to update the KG repo to a KGB version
that splits parts. Nothing is committed or pushed.

One log line listing all parts with `prev=` and `new=` counts is emitted on every push attempt,
pass or fail. The `fetched=false` flag check (which guards against a docs-only push replacing a
tracker-enriched graph) runs first; it marks the run held rather than throwing, and the part
comparison then computes the table.

**Fly session image pinning (AII-534, updated AII-555).** The Fly sender (`src/restate/kg-refresh-senders.ts`) resolves the
session machine image via `resolveRunnerImageForDispatch` (`src/repo-image.ts`), the same
function the standard implement and planning dispatch paths use. Resolution order:

1. Per-repo `.ai-implement/image.yml` override always wins.
2. An explicit orchestrator-wide default (`AI_IMPLEMENT_RUNNER_IMAGE` or legacy `SESSION_IMAGE`).
3. Falls back to `undefined` — the target workflow's own `AI_IMPLEMENT_RUNNER_IMAGE` variable
   (if set) applies, then the workflow's built-in default image.

The source-commit pairing policy that pinned each run to the exact runner image baked at the
same orchestrator commit (via the deleted `resolveKgRefreshSessionImage`) was removed by AII-557:
it required an anonymous registry round-trip on every dispatch, and the channel tag (`latest` /
`next`) already tracks the correct image pair for both the implement and kg-refresh paths.

## Failure history

Each of these shipped a degraded or blocked deploy, and each is now covered by a guard.

| Date | Failure | Fix |
|---|---|---|
| 2026-08-07 | Sidecar deployed by hand from an rsync'd tree; `kg/` empty in git, machine at 256 MB | AII-322 — build-secret clone, materialize from snapshot, 512 MB committed |
| 2026-08 | "No embeddings" reports blamed on the embed step | AII-323 — it was the Docker layer cache reusing a stale materialize layer; a build secret is not a cache key, so `--no-cache` is mandatory |
| 2026-08 | Model fetched from the network at build and at query time | AII-323 — bake the model into `FASTEMBED_CACHE_PATH`, warm it as its own step |
| 2026-08 | Type-filtered tools returned empty against a loaded graph | `sources.yml` missing from the image; without it the server falls back to a placeholder IRI namespace |
| 2026-08-18 | Self-deploy v111 built the previous snapshot; v112 minutes later was correct | Remote-builder git-cache lag on a `--depth 1` clone — wait and redeploy |
| 2026-08-19 | v115 shipped lexical-only after the embed step was OOM-killed at ~21k quads / 1,438 cards | KGB-8 — free the rdflib graph before embedding, pre-allocate the output array, embed in slices of 64 |
| 2026-08-20 | A degraded build was indistinguishable from a healthy one | AII-422 — `.embeddings-failed` receipt, `KG_EMBEDDINGS_DEGRADED`, `kgDegraded` on health, notification, and `get_tenant_health` |
| 2026-09-08 | First guard-clean, stamp-clean run (34273291848) failed at the push with 403: `origin` was bare and the first credential helper to answer for github.com was dependency-auth's read-only token, not the kg-push helper | `kg-snapshot-push` pushes with the primary token in the origin URL, the `push.ts` shape; the kg-push helper is no longer consulted (its deletion is AII-583) |
| 2026-09-08 | With the report step gone, the stale-stamp gate read `snapshot/embeddings.stamp`, a file only hand edits and that agent ever wrote; the first guard-clean run (34270413381) failed `KG_SNAPSHOT_STALE` on it | The gate reads `age_stamp` from `snapshot/embeddings.meta.json` — the ingest's own stamp and the one the rail's materialize checks — with the legacy file as fallback |
| 2026-09-08 | The kg-refresh report step (feedback-loop) re-ran the ingest by hand without a GitHub token and rewrote `snapshot/parts/` without `pr.nt`; the guard refused three runs | The report step is removed from `pipelines/kg-refresh.yml`; the ingest step's counters and `ai-output/kg-ingest.log` (AII-581) plus the snapshot-push guard are the report |
| 2026-09-08 | Refresh rail's materialize OOM-killed at ~31.6k quads (271 MB RSS beside the serving sidecar on a 512 MB machine); the rail refused the swap and kept serving the old graph | `fly.toml` memory raised to 1 GB — the documented headroom figure, not a code change |

### Row conclusions and dashboard outcomes (AII-1472)

`KgRefresh` is the only writer of a kg-refresh job row, and every close carries a conclusion:

| Close | Status | Conclusion |
|---|---|---|
| Success, no-new-data, clean dry run | `completed` | `passed` |
| Ok with warnings (`guardVerdict: "warnings"` or a non-empty `warnings` list), live or dry run | `completed` | `warnings` |
| Held at the decision gate (AII-1490) | `completed` | `awaiting_decision` until accept, cancel, or timeout re-closes the row |
| Not ok, including a refused dry run | `failed` / `timed_out` | the failure code (`dry_run_refused` when the report carries none) |

The Pipelines badge for a `kg-refresh` row reads **awaiting decision** (warn style, also on the KG Pipelines dispatch log; counted as `awaitingDecisionCount` in `get_tenant_health`, not in `inFlightJobCount`), **passed**, **completed with warnings**, or **failed** from
status and conclusion; other run kinds keep their status label. A legacy row (`completed`, no conclusion)
keeps the plain `completed` label. The KG page's last-refresh line shows the same three outcomes for live
refreshes (**passed**, **completed with warnings**, or **failed**, as above); dry runs appear only as Pipelines rows.

## KG-refresh outcome visibility (AII-496)

Every terminal outcome (success, no-new-data, failure) calls `handleKgRefreshOutcome` in
`src/index.ts`, which drives two visibility surfaces:

**Webhook notification** (`NOTIFY_WEBHOOK_URL` + `NOTIFY_TYPE`). `notifyKgRefreshOutcome` in
`src/notify.ts` sends a Slack or Teams message for every outcome. Failure messages include a
human-readable classification from `classifyCompletion` (phase `kg-refresh`) plus the failure code
or reason. A TTL-timeout outcome is classified as `status: "timed_out"` so the notification reads
"KG Refresh hit the time limit." rather than the generic "KG Refresh failed." The function
parallels the existing `notifyCompletion` shape: one function per provider, a shared label helper.

**Failure report issue** (`kg_refresh_report_issue` admin setting, saved via `/api/settings`).
When set to a Linear issue key (e.g. `AII-99`), a failure outcome posts a comment on that issue
with the classification text, failure code / reason, and dispatch ID. The orchestrator finds the
Linear mapping and calls `provider.postComment` with its own credentials; no credential ever
leaves. Only the first Linear mapping (sorted alphabetically by project key for determinism) is
used — a multi-Linear-workspace scenario would need a designated-mapping concept, which is not
yet implemented.

**Stuck-watchdog carve-out.** `remediateStuckJob` and `remediateFailedJob` in
`src/stuck-watchdog.ts` both return early when `job.phase === "kg-refresh"`. This is
forward-proofing: kg-refresh jobs are not yet tracked in `dispatch_log` (they use the
`onRunnerComplete` callback path via `runner-callback.ts` instead), so
`getInFlightJobs()`/`monitorJobs()` never routes one into those remediation functions. The guard
is in place so that if kg-refresh jobs are ever logged, the watchdog does not attempt to reset or
close them the way it does for implementation jobs.

**Exactly-once guarantee.** A failed run produces exactly one webhook notification and, when the
report issue is configured, exactly one tracker comment. The stage guard added to `onRunnerComplete`
(`if (stage !== "ingest-running") return;`) prevents a late runner callback from re-entering the
critical section after the TTL watchdog has already resolved the run.

## Retrospective: the dispatched refresh (2026-09-03 → 09-06)

### Retrospective — what happened

AII-495 wired `POST /api/kg/refresh` to dispatch a Claude runner when the source repo has no newer snapshot. On 2026-09-03, a refresh was triggered on the testing orchestrator for the first time with runner dispatch enabled. Two bugs blocked the run from completing; both were diagnosed and fixed within the window.

**AII-544 — progress token not minted.** The kg-refresh dispatch minted only a result token (`audience: "result"`). The `POST /api/runner/kg-tracker-data` endpoint gates on `audience = "progress"`, so the runner received 403. The `kg-tracker-data` step no-oped silently (`RUN_PROGRESS_TOKEN` absent → early return). Fix: mint a progress token alongside the result token and pass it as `RUN_PROGRESS_TOKEN` in `extraEnv`.

**AII-548 — `runnerCallbackUrl` carried the full result URL.** The `RunConfigV1` field was set to `RUNNER_CALLBACK_BASE_URL + "/runner/result"` (the full callback URL) instead of the bare base URL. Every runner-side client that appended its own path produced a doubled path — `/runner/result/runner/result`, `/api/runner/kg-tracker-data/runner/result`, etc. — all of which hit the admin-auth wall and returned 401. Fix: `runnerCallbackUrl` is always the bare base URL (e.g. `https://my-orchestrator.fly.dev`); each client is responsible for appending its own path suffix. This contract is now documented in `docs/issueless-runs.md` §3.

After both fixes landed, the review of the implementation also identified an architectural pattern: the kg-refresh dispatch introduced several sibling files alongside existing ones rather than parameterizing the originals. The architecture table below names each pairing and records the cleanup issues so the next issueless run kind starts from the shared list rather than repeating the same proliferation.

### Architecture — what is shared and what is kg-refresh-only

| Component | Shared / existing path | kg-refresh-only path | Status |
|---|---|---|---|
| GHA workflow | `workflows/claude-implement.yml`; phase from `run_config.runnerPhase` | `workflows/claude-kg-refresh.yml` | removed by AII-556 ✓ |
| Runner-side pipeline | *(step sequence in `WORKFLOW.md`)* | `pipelines/kg-refresh.yml` | present |
| Session image resolution | `src/repo-image.ts` `resolveRunnerImageForDispatch` | `src/repo-image.ts` `resolveKgRefreshSessionImage` | removed by AII-557 ✓ |
| Orchestrator state machine | — | `src/kg-refresh.ts` | present |
| Pipeline entrypoint | — | `src/pipeline/kg-refresh-run.ts` | present |
| Tracker data step | — | `src/pipeline/steps/kg-tracker-data.ts` | present |
| Snapshot push step | — | `src/pipeline/steps/kg-snapshot-push.ts` | present |
| Push credential | `src/pipeline/steps/push.ts` `refreshRunnerGithubCredentials` | — | removed by AII-583 ✓ |
| Callback routing | `src/runner-callback.ts` (carve-out within shared file) | — | present |
| Dispatch function | — | `src/restate/kg-refresh-senders.ts` `createKgRefreshSenders` | present |

The rule for future run kinds: prefer a parameter of an existing file over a new sibling. Each row in the "kg-refresh-only" column that has a "shared / existing" counterpart is a finding — `claude-kg-refresh.yml` should have been a parameterized call to `claude-implement.yml`, `resolveKgRefreshSessionImage` should have been a parameter of `resolveRunnerImageForDispatch`, and the kg-push credential helper should have reused `refreshRunnerGithubCredentials` from the standard push step. AII-556, AII-557, and AII-583 collapse those pairs. Rows with no shared counterpart (the state machine, pipeline steps) are legitimately kg-refresh-only and belong exactly where they are.

## Lineage

| Wave | Issues | Result |
|---|---|---|
| MCP endpoint | AII-296, AII-297, AII-302 | `/mcp` route, OAuth, single-machine deploy |
| Durable image | AII-322, AII-323 | Build-secret clone, materialize from snapshot, baked model |
| Shared graph | AII-324, AII-326, AII-327, AII-328, AII-329 | Orchestrator KG as source of truth, age stamp, skills migrated |
| Usability | AII-346 | Refresh tokens — hourly re-auth was unusable |
| Deploy ownership | AII-353, AII-355 | Self-deploy, source stamps, availability |
| Docs ingestion | KGB-2 through KGB-5, KGA-2, BDS-38 | Crawl, section chunks, citable anchors |
| Scaling | KGB-8, AII-422 | Bounded-memory embedding, and a receipt when it still fails |
| Autonomous ingest | AII-493, AII-494 | kg-refresh run kind: Claude runner follows the ingest playbook; runner-callback endpoint vends tracker data; snapshot push uses the standard credential-refresh path |
| Autonomous ingest | AII-493, AII-494 | kg-refresh run kind: runner-callback endpoints vend scoped push token and tracker data |
| Deterministic ingest step | AII-571 | kg-ingest is a deterministic pipeline step; the report step that followed it was removed on 2026-09-08 (see the history table) — no agent runs in a kg-refresh workspace |
| Runner dispatch + stage machine | AII-495 | `POST /api/kg/refresh` dispatches the runner when ingest is needed; persisted stage machine (idle → checking → ingest-running → snapshot-landed → staging → terminal) survives restarts; live TTL watchdog; `/admin#deployments` stage badges |
| KG-visible outcomes | AII-496 | Slack/Teams notification + Linear failure comment on every terminal outcome; TTL-timeout reaches the "hit the time limit" classifier; stuck-watchdog carve-out; exactly-once guarantee via stage guard |
| Credential preflight | AII-585 | `runKgRefreshPreflight` probes KG write token and code/secondary-repo read tokens synchronously in `trigger()` before dispatch; returns `422 preflight-failed` on any missing grant; result exposed in `get_tenant_health` as `kgRefreshPreflight`; gate `"preflight"` added to `RefreshGate` |
