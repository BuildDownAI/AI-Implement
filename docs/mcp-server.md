# The MCP server

The orchestrator serves one MCP endpoint, `/mcp`, so a Claude session (and every BuildDown skill that runs in one) can ask the orchestrator questions and, for a declared few actions, act on it. This is the auth and tools-service reference: the door, the identity contract, the tools service and its entry points, every tool with its role, and failure behaviour. The OAuth endpoints and the image build live in [kg-sidecar.md](kg-sidecar.md); who may sign in and with which role — the allowlist itself — is in [access-model.md](access-model.md); the Restate mechanics behind the tools service (the sidecar, the SDK endpoint, `tool()`'s wrapper) are in [restate.md](restate.md) § "The tools service", and the reusable rules for building on Restate are in [restate.md](restate.md) § "Working with Restate: patterns and pitfalls".

Reference for `src/restate/tools.ts`, `src/mcp.ts`, `src/mcp-oauth.ts`, and `src/mcp-identity.ts`.

## The door

`/mcp` is a JSON-RPC endpoint. Two methods matter: `tools/list` and `tools/call`. A request carries a bearer token minted by the MCP OAuth flow; nothing else is accepted, and an admin-UI session or an access code never reaches `/mcp`.

The handshake methods `initialize` and `ping` are answered by the orchestrator itself, `notifications/initialized` (and every other notification) is acknowledged with an empty 202, an unknown JSON-RPC method answers `-32601`, and a non-POST request answers 405. A tool name that is not a string or not snake_case answers `-32602`; a well-formed name is sent to Restate, and one the service does not have comes back as a tool result with `isError: true` and the ingress's `404 ...` text, the same answer as `POST /api/tools/<name>`. Nothing on `/mcp` is proxied anywhere: the door implements the streamable-HTTP contract itself and has no SSE channel and no server-side session.

## Identity: kind, role and the caller

Every caller `/mcp` sees is resolved to one `Caller` (`src/mcp-identity.ts`): `{ kind, email, role, grants }`. `IdentityKind` is `"human" | "system" | "service"` — a human sign-in, in-process/system code (`systemCaller()`, always `role: "admin"`, `email: null`), or a trusted machine (`serviceCaller()`, `role: "user"`, `email: null`, never `admin`; audit actor `control-plane`) — with a read-only `"run"` kind reserved for [AII-702](https://linear.app/eudoxus/issue/AII-702/accept-a-run-capability-at-mcp-as-a-read-only-run-identity) (see "Run identities" below). `role` is `"user" | "admin" | null`, resolved from the allowlist entry that admits the caller's email — `null` for an identity with no entry. `caller` travels with every Restate tool call instead of a bearer token, because the ingress journals request bodies durably and a credential has no business sitting in that journal (`tool()`'s wire shape, `src/restate/tools.ts`, `docs/restate.md` § "The tools service").

A handler declares its required role separately from its mutability. Most reads are `role: "user"` and every allowlisted identity can see and call them. Every handler states its own operation — there is no role-derived default; privileged reads are `role: "admin"` with `operation: "read"`, so they are admin-only reads and opt out of write audit and idempotency behavior. The wrapper publishes that choice as `mcp.operation` next to `mcp.role`. `list_projects` and `get_project_binding` both select their fields explicitly and omit `extraEnv`, so runner environment values never leave through a read.

A **write** exists on `/mcp` only if it is a handler on the `orchestratorTools` Restate service that publishes `operation: "write"` in its `mcp.operation` metadata — the door keeps no tool list, it reads each handler's published operation. Both doors ask `toolOperation()` (`src/restate/tools-client.ts`) for that operation only when the caller supplies an idempotency key, and attach the key only for a write. Write handlers declare their role in their `mcp.role` metadata (`tool()`, `src/restate/tools.ts`): every write declares `role: "admin"` except `unpark_issue`, which declares `role: "user"` ([AII-2511](https://linear.app/eudoxus/issue/AII-2511/let-the-user-role-call-unpark-issue-and-keep-machine-callers-out)). The role is asserted inside that wrapper, not by the adapter, so the check holds regardless of which entry point reaches the handler. The thirty-four write handlers are the whole write surface (`call_orchestrator_tool`, below, only reaches these declared tools, with their own checks): there is no tool that calls an arbitrary admin route, and every mutation not among them — allowlist removals, role changes and domain entries, secret writes, deploys — stays on the admin API and its UI.

A caller's role satisfies a handler's declared role when it equals that role or is `admin` (the same superset rule `docs/access-model.md` § Roles uses). A caller whose role does not satisfy it gets a tool result with `isError: true` and the text `forbidden: <tool> requires the <role> role`; a grant-only tool instead requires `forbidden: <tool> requires the <grant> grant`, so even an admin is refused when `grantOnly` is declared and the grant is absent. A `service` caller is refused on every write when the role alone would have admitted it but it holds no matching declared grant — its `user` role is never enough — with the text `forbidden: <tool> is not available to a machine caller`; a write that declares a grant is open to a service caller that holds it. `tools/list` also omits the tools the caller's role and grants cannot use, but the check inside `tool()` is the boundary. Each write call, allowed or refused, is logged as one line with the actor's email, the tool, the role, and the result — written by the wrapper itself, so a call that reaches a handler through `POST /api/tools/<name>` or `callToolAsSystem` (see "Entry points" below) is audited too, not just a call through `/mcp`. (Mechanism: [AII-381](https://linear.app/eudoxus/issue/AII-381/mcp-write-tier-admin-role-tools-add-project-set-runner-mode-pause), moved onto the tools service by [AII-713](https://linear.app/eudoxus/issue/AII-713/migrate-the-declared-mcp-writes-into-the-tools-service-as-durable); the machine rule is [AII-2511](https://linear.app/eudoxus/issue/AII-2511/let-the-user-role-call-unpark-issue-and-keep-machine-callers-out); decision record: ADR 015.)

`grants` is a readonly array of `"deploy" | "projects" | "secrets" | "webhooks" | "access"`, empty for human and system callers and for read-scoped service tokens. The wrapper accepts the required role **or** an explicitly declared matching grant; for a `service` caller on a write, only the grant admits it, because the role alone (always `user`) is not enough. Eighteen production tools declare a grant: `get_fly_setup` declares `grant: "secrets"`, `start_deploy` declares `grant: "deploy"`, `set_project_agent_mode`, `set_project_execution_mode`, `apply_creation_settings`, `get_project_stage_settings`, `get_chatgpt_plan_status`, `set_project_stage`, `set_model_settings`, `set_ab_test_share`, `add_project`, `create_issue`, `update_project_settings`, `add_model_account`, `update_model_account` and `delete_model_account` declare `grant: "projects"`, `deliver_github_webhook` declares `grant: "webhooks"`, and `set_builddown_access` declares `grant: "access"`. The other sixteen grant-declaring tools — `get_fly_setup`, `start_deploy`, `set_project_agent_mode`, `set_project_execution_mode`, `apply_creation_settings`, `get_project_stage_settings`, `get_chatgpt_plan_status`, `set_project_stage`, `set_model_settings`, `set_ab_test_share`, `add_project`, `create_issue`, `update_project_settings`, `add_model_account`, `update_model_account` and `delete_model_account` — admit human admins, `systemCaller()`, and control-plane tokens with their matching scope; human users and read-scoped tokens are forbidden. `deliver_github_webhook` and `set_builddown_access` are **grant-only** (`grantOnly: true`): each requires its control-plane token to carry the matching grant — `orchestrator:webhooks` or `orchestrator:access` respectively — and refuses human admins, human users and `systemCaller()`, none of which carry a grant. `deliver_github_webhook` is grant-only because it forwards an event with no HMAC check, so a signed-in user or admin must not be able to inject one; `set_builddown_access` is grant-only because the access switch belongs to the control plane. A grant never promotes a service caller to `admin` and cannot reach admin tools without a matching grant declaration. Missing grants in older journaled wire inputs default to `[]`.

## Which client holds which token

The client table covers how each kind reaches `/mcp` today:

| Kind | Reaches `/mcp` via | Email | Role |
| -- | -- | -- | -- |
| `human` | An OAuth access token (authorization code with PKCE, dynamic client registration; endpoints in [kg-sidecar.md § MCP OAuth](kg-sidecar.md#mcp-oauth)), verified by `verifyMcpToken` (`src/mcp-oauth.ts`) | The OIDC identity's email | The allowlist entry that admits the email, re-checked every request; `null` for an identity with no entry |
| `system` | Not over HTTP — `systemCaller()` is called by in-process code that needs an unattributed, unrestricted identity | `null` | Always `admin` |
| `service` | Not over `/mcp`. A machine caller (the BuildDown control plane), reached only through `POST /api/tools/<name>` with a control-plane token ([AII-1514](https://linear.app/eudoxus/issue/AII-1514/accept-a-builddown-control-plane-token-on-post-apitoolsname-as-a-read)) | `null` | Always `user`; only an explicit matching `deploy`, `projects`, `secrets`, `webhooks`, or `access` tool grant can allow an admin tool |

Access tokens default to one hour (`MCP_ACCESS_TOKEN_TTL` seconds); refresh tokens live 30 days and rotate with reuse detection. The refresh grant runs behind the `RefreshAuthority` seam (`src/mcp-identity.ts`): `SqliteRefreshAuthority` (`src/mcp-oauth.ts`) was its first implementation; `RestateRefreshAuthority` (`src/restate/operator-object.ts`) is the default as of AII-709, serializing concurrent refreshes of one client id through the `Operator` Virtual Object (`docs/restate.md` § "The Operator object"). Its `rotate()` resolves to a `RefreshOutcome`: `ok` (fresh access + refresh tokens), `replay`, `expired`, `denied` (invalid token, `client_id` mismatch, or an identity the allowlist no longer admits), or `unavailable`.

The matching allowlist entry's role is what the write tier consults; it is read on every call and never stored in the token.

## What ends a session

An identity's ability to keep using its current or next token:

| Event | Effect |
| -- | -- |
| Access token expires (`MCP_ACCESS_TOKEN_TTL`, default one hour) | 401 on the next call; the client refreshes |
| Allowlist removes the identity | The per-request re-check denies on the very next call — not at token expiry, and not up to an hour later |
| Refresh token expires (30 days) | `RefreshOutcome.expired` → `invalid_grant` on the next refresh attempt |
| Refresh token replayed (already rotated away) | `RefreshOutcome.replay` → the entire rotation family is revoked (`revokeFamily`), and every token in the chain, including any legitimately-rotated successor, stops working |
| Allowlist re-check denies a refresh (identity no longer on the allowlist) | `RefreshOutcome.denied` → the rotation family is revoked and `invalid_grant` is returned |
| Allowlist unreadable (database fault) | `RefreshOutcome.unavailable` → 503, and the rotation chain is left untouched — a transient read failure must not look like a removal |

## The tools service and discovery

Tools come from two places and are merged into one list:

* **Three tools the doors serve themselves:** `get_session_identity`, because it reports the door's own state for this request, and the two fixed tools `list_orchestrator_tools` and `call_orchestrator_tool` (see "The two fixed tools" below).
* **Every other tool** is a handler on the `orchestratorTools` Restate service (`src/restate/tools.ts`, `docs/restate.md` § "The tools service"), discovered from Restate's admin API on each `tools/list` and called through the ingress on `tools/call`. Ordinary reads (`get_*`, `list_*`, and the seven `kg_*` tools) are `role: "user"`; privileged reads are `role: "admin"` with explicit read operation semantics; all thirty-four declared write handlers publish `operation: "write"`, `import_environment_credential` included, and thirty-three of them declare `role: "admin"` — `unpark_issue` declares `role: "user"` ([AII-2511](https://linear.app/eudoxus/issue/AII-2511/let-the-user-role-call-unpark-issue-and-keep-machine-callers-out)). Every tool's role and operation live on the handler's own `mcp.role`/`mcp.operation` metadata; alternate grants and grant-only admission are published as `mcp.grant`/`mcp.grantOnly` and discovery applies the same admission rule as the handler, asserted inside the shared `tool()` wrapper; neither door keeps a hand-maintained tool list. A `service` caller is hidden from every write it does not hold a declared grant for, even when its `user` role matches.

The `kg_*` handlers call the KG sidecar through `MemoryProvider.callKgTool` (`src/kg-provider.ts`) rather than proxying the HTTP request; absent a provider, or when the provider lacks the tool's capability, the handler answers a tool result with `isError: true` and the same text `/mcp` always used, and `tools/list` omits those tools. When Restate itself is unreachable, a handler call — read or write — answers `503 restate-unavailable` and the discovered tools drop out of `tools/list` until it recovers. A write carries a Restate idempotency key only when the caller supplies one explicitly via the MCP `_meta` extension point — `params._meta.idempotencyKey` on `tools/call`, validated against `^[A-Za-z0-9._:-]{1,128}$` (a key outside that shape answers `-32602` and the tool never runs; the shape is shared with `src/admin.ts` via `IDEMPOTENCY_KEY_SHAPE`, `src/mcp.ts`) — prefixed with the caller's identity (`scopeIdempotencyKey`, `src/mcp.ts`, so two callers that reuse one literal key cannot collide; the caller's own key stays the suffix) and forwarded as `deps.idempotencyKey` to `callTool` (`src/mcp.ts`). Whether the call is a write comes from the handler's published `mcp.operation` through `toolOperation()`, read from a short-lived cached tool list shared with the wrapped-call name check; a read or an unknown handler ignores the key and the call is still sent, and a failed discovery ignores it only when no cached list exists — with one, the last-known operation applies. `/mcp` never derives one: it is stateless (no session id, and an MCP client restarts its JSON-RPC ids on every connection), so nothing in the request names "one connection's attempt at this call" except what the caller states. Omitting `_meta.idempotencyKey` means no key at all — the write runs every time, which is correct for a stateless door where a repeat is ordinarily a new intent, not a lost-response retry. Reads ignore the field entirely, valid or not. `POST /api/tools/<name>` (`src/admin.ts`) honours the same contract via an `Idempotency-Key` request header, for a caller such as CI with no MCP client.

Skills find the server at session start with a ToolSearch for `get_project_binding` (no `CLAUDE.md` key names it; `kg.mcp_server` is retired), then discover tools by description, so a new read tool is usable the day it ships. A skill that performs a declared write calls `get_session_identity` first and stops with a clear message when the caller's role does not satisfy that tool's declared role: every write is admin-only except `unpark_issue`, which a `user` may call ([AII-2511](https://linear.app/eudoxus/issue/AII-2511/let-the-user-role-call-unpark-issue-and-keep-machine-callers-out)). Read-only skills never call a write tool, whatever the role.

## The two fixed tools

An MCP client can keep an old copy of the tool list until it reconnects. These two tools never change shape, so a client that has them can use a new tool or argument at once. This is the AI-Implement side of Control-Plane ADR 009 (built there as CON-340).

| Tool | Arguments | Annotations | What it does |
| -- | -- | -- | -- |
| `list_orchestrator_tools` | none | `readOnlyHint: true` | Returns what `tools/list` gives this caller, read at call time: `name`, `description`, `inputSchema` and, where a tool has them, `annotations`. Only the two fixed tools carry annotations. |
| `call_orchestrator_tool` | `name` (string, required), `arguments` (object) | `readOnlyHint: false`, `destructiveHint: true` | Runs the named tool exactly as a direct call. |

**Frozen rule: the names, arguments and annotations of these two tools never change.** A client may hold an old copy of them forever, so a change would break it with no way to tell it. Do not add, remove or rename an argument. A test in `src/__tests__/mcp.test.ts` pins them; descriptions may change.

* **One code path.** Each door (`/mcp` and `POST /api/tools/<name>`) unwraps a `call_orchestrator_tool` request first (`unwrapToolCall`, `src/mcp.ts`) and then runs the inner call as a direct one: the same identity, role, grant and operation checks, idempotency rule, answer and errors. The wrapper has no role or operation of its own, so it is a write only when the inner tool is a write: a read-scoped token can read through it and gets the direct refusal for a write. It gives no extra access, and reaches only the tools listed here, never an admin route.
* **Refusals.** Its own name is refused before any other work (`/mcp`: `-32602`; POST: `400`). A name that is missing, malformed or unknown is refused as the door's usual unknown tool (`-32602`; `404`), before the idempotency lookup, the log line and the call. A known name is one the door serves itself or one that the shared cached tool list holds, whatever the caller's role; the cache holds the unfiltered catalogue, never one caller's list, and the door keeps no list of its own. So `get_session_identity` is unknown to the wrapper on the POST door, and a direct call of an unknown well-formed name still answers the ingress's `404 ...` tool error. A name missing from a fresh cached list causes one new discovery read, so a tool added by a deploy works at once; a name missing from a list this call has just read is refused without a second read. A name the cached list does hold keeps working through a failed read. When the discovery read fails — there is no cached list, the held list is stale and does not contain the name, or the forced read for a missing name fails — the door cannot tell whether the name exists, so it dispatches nothing (no idempotency lookup, log line or call) and answers `503 restate-unavailable`; the unknown-tool refusal (`-32602`; `404`) is given only after a successful read. A catalogue that is read and holds no tools makes every handler name unknown, is not cached, and removes an older cached list. The door's own tools need no catalogue.
* **Logging.** The door logs one line per wrapped call, `[mcp] call tool=<inner> via=call_orchestrator_tool kind=<kind>`, with no argument value and no idempotency key. The inner tool's own write audit line is the same as on a direct call.
* **Client approval.** A client approves tools by name. Allowing `call_orchestrator_tool` therefore allows every write that the caller's role and grants permit.

## Entry points

Four ways to reach a tool's result, all going through the same handler and the same role assertion (`tool()`'s wrapper, `src/restate/tools.ts`) for a tool bound to the Restate tools service — there is no separate auth mechanism per entry point.

| Entry point | Credential | Notes |
| -- | -- | -- |
| `/mcp` | OAuth bearer token | `tools/call`, described above. |
| `POST /api/tools/<name>` | Admin session (the same session every other `/api/` route requires), **or** a BuildDown control-plane token as `Authorization: Bearer` (`src/control-plane-token.ts`) | For a caller with no MCP client, such as CI. Maps the session to `Caller { kind: "human", email, sub, provider, role, grants: [] }` using the session's own resolved identity and role — never defaulted to `admin`; an access-code session has a null email, sub and provider. `<name>` must match `^[a-z][a-z0-9_]{0,63}$`; anything else answers `404 { error: "unknown tool" }` before the ingress is reached. The two fixed tools work here too; `list_orchestrator_tools` omits `get_session_identity`, which only `/mcp` serves. A control-plane token is a JWT from `BUILDDOWN_OIDC_ISSUER` (https; keys from the discovery `jwks_uri`, which must be https on the issuer's host) whose `aud` contains this orchestrator's `OAUTH_REDIRECT_BASE_URL` (exact string match, no trailing-slash normalisation), whose `scope` includes at least one of `orchestrator:read`, `orchestrator:deploy`, `orchestrator:projects`, `orchestrator:secrets`, `orchestrator:webhooks`, or `orchestrator:access`, and whose `exp` is in the future (60 s leeway). It maps to `Caller { kind: "service", email: null, sub: null, provider: null, role: "user", grants }`: deploy scope adds `deploy`, projects scope adds `projects`, secrets scope adds `secrets`, webhooks scope adds `webhooks`, access scope adds `access`, independently; read scope adds no grant. Every admin tool without a matching grant is refused by the wrapper. It is accepted on this route only; every other `/api/` route answers 401 to it. Inactive when either env var is unset. A refused token records one `401` auth event (`expired` or `invalid`, no token text). A run capability ([AII-688](https://linear.app/eudoxus/issue/AII-688/run-identity-on-restate-for-kg-refresh-capabilities-mcp-reads-and-the)) is a later, separate entry point. |
| `Runner_<runId>` Restate service | The runner's existing Restate connection; the `run` handler builds the caller itself | The handler calls an allowlisted read tool of `orchestratorTools` (today `kg_hybrid_search`) for the pipeline, with `serviceCaller()`: `Caller { kind: "service", email: null, sub: null, provider: null, role: "user", grants: [] }`. It does not pass the `restateCanServe` check or the idempotency key of `callTool` in `src/restate/tools-client.ts`; that is acceptable for a read tool. The pipeline never sends to Restate itself. |
| In-process | None | `callToolAsSystem` (`src/restate/tools-client.ts`) calls the handler directly with `systemCaller()` — for orchestrator code that wants a tool result without an HTTP hop. |

## Tools

Every tool's `Role` column comes straight from its handler's `mcp.role` metadata (`src/restate/tools.ts`), the same value `discoverTools()` surfaces and `tool()` asserts — this table doesn't declare anything of its own.

Reads, orchestrator-native:

| Tool | Role | Returns |
| -- | -- | -- |
| `check_openrouter_costs` | admin | Operator-only comparison of stored invocation costs against OpenRouter generation records; see below. |
| `list_orchestrator_tools` | user | The caller's current tool list; see "The two fixed tools". |
| `call_orchestrator_tool` | user | The answer of the named tool; see "The two fixed tools". `user` means every caller may use the wrapper; the inner tool's own role and grants apply. |
| `get_session_identity` | user | The caller's email, provider, and role (`user`, `admin`, or `null` for an identity with no allowlist entry), as the allowlist resolves them now; `kind` (`"human"` today); `token: { issuedAt, expiresAt, clientId, clientPath }` for the access token that resolved this request; `refresh: { expiresAt } | null`, the refresh token's expiry from the `Operator` object's `describe()` — `null` when the client has no live refresh token, or during a Restate outage (never an error: identity must answer regardless). Admin-only skills call this first. A skill that reads `get_session_identity` should warn the operator when `refresh.expiresAt` is within 48 hours, so a re-auth happens before the refresh token itself expires. |
| `get_tenant_health` | user | Runner mode, in-flight jobs, pending gap-fills, project count, KG degraded flag, `kgUnavailable` + `sidecar` (the sidecar liveness probe's `reachable`/`toolsListed`/`lastError`/`checkedAt`), `restateRetentionDays` and `volumeSnapshotRetentionDays` (the two retention settings), the kg-refresh credential preflight rows, and `setupChecks`: the last setup-check run's rows (`id`, `title`, `state`, `project`), its failing core count and `checkedAt`, or `null` before the first run ([setup-checks.md](setup-checks.md#in-a-running-orchestrator)) |
| `list_orchestrator_warnings` | user | One short list of active warnings, the same for every caller: `{ warnings: [{ id, title, state, project?, checkedAt }] }` with times in epoch milliseconds. In this order: `disk.free-space` (disk state `warn` or `fail`), `kg.unavailable` (`fail`), `kg.degraded` (`warn`), then each stored setup-check row in state `warn` or `fail`, in stored order (`checkedAt` is the row's own, else the run's; `project` only on a row of one project). Disk and KG warnings carry the time of the call. No `detail` and no `fix`: those stay with admins ([ADR 047](adr/047-orchestrator-setup-checks-only-read-and-what-they-show-depends-on-who-can-reach-an-admin.md)). An empty list means no source reports a warning; a `cannot-verify` row is not one. There is no "Restate not ready" warning, since the tool cannot answer then; `GET /` reports it. |
| `get_kg_graph_counts` | user | Counts triples in every named graph of the Stardog KG database (read-only). Answers `{ db, graphs: [{ graph, triples }], totalTriples }`; with no named graphs `graphs` is `[]` and `totalTriples` is `0`. `totalTriples` sums every named graph and can be larger than the `stardog-verify` count because Stardog's own graphs (`tag:stardog:...`) are included. Errors: `kg-graph-source-not-configured` (no deps bound), `not-stardog` (a local-graph image), `stardog-values-missing` (no database, namespace or credential, where a credential is a stored token or [password mode](kg-sidecar.md#serving-from-a-remote-store); in password mode an empty namespace [defaults from the database name](kg-sidecar.md#serving-from-a-remote-store)), each with no query; `stardog-query-failed` with `detail` (the client's sanitized message) when Stardog fails. Every answer is a JSON text result without `isError`, and every answer without `isError` also carries the same object in `structuredContent`. Recorded exchanges and the argument schema: [contracts/get_kg_graph_counts/](contracts/get_kg_graph_counts/) (`ok`, `empty`, `query-failed`, `not-configured`). **Each call is one billed Stardog query** and is not retried. |
| `get_kg_status` | user | KG refresh rail state: stage, served stamp, materialize path, last refresh outcome and gate, plus `kgUnavailable` + `sidecar` (same shape as `get_tenant_health`). `stage` is derived, not stored: with no in-flight marker on the `KgRepo` object it comes from `lastRefresh` (none → `idle`; `ok` → `serving`; a failed `answers`, `vectors`, `canary`, or `stamp` gate → `reverted`; gate `ingest-needed` → `idle`; any other failure → `failed`); with a marker it comes from the `KgRefresh` workflow's `step` (a null `step` — the workflow has not journaled one yet — `reserve`, `dispatch` → `checking`, as `kgStageForStep` in `src/restate/tools.ts` maps it; `await-progress`, `cancelling`, `dry-run-report`, and the `watch-*` and `reconcile-*` polling steps → `ingest-running`; `merge`, `delete-branch` → `snapshot-landed`; every later step → `staging`). When the workflow's `status()` names a `runnerStep`, the result gains `runnerStep: { id, status }` and `stage` comes from `kgStageForRunnerStep` instead: `clone`, `kg-scope-reconcile`, `dependency-auth`, `clone-code-repo`, `clone-secondary-repos`, `kg-tracker-data` → `checking`; `kg-ingest` → `ingest-running`; `kg-snapshot-push` → `snapshot-landed` once `passed`, else `ingest-running`. After a refresh ends, `lastRefresh.steps` holds the table of every runner step the workflow saw (`id`, `status`, `startedAt`, `endedAt`, `durationMs`), in pipeline order; a step the runner never reported is absent. When `lastRefresh.held` is true, a `kg-snapshot-push` step stored as `failed` reads `held` in this answer (also used by `GET /api/kg/status`); the stored record stays unchanged. `currentRun: { triggerId, step, decisions, held } | null` is filled from the in-flight run's `KgRefresh.status()` (no extra call) and is `null` with no run in flight or when the workflow cannot be read. At step `decision` with the `decide` promise unresolved, `stage` is `awaiting-decision` ahead of the `runnerStep` rule and `held` is the held view plus its PR link: `{ snapshotPr, snapshotPrUrl, partTable, cause, failedTeams, acceptBlocked, lostTeams, sources, decideBy }` (`snapshotPrUrl` is `null` when `snapshotPr` is); `decisions` is `["cancel"]` when `acceptBlocked` is true, else `["accept", "cancel"]`; once decided `decisions` is `[]` and `stage` reads `staging`. When the workflow cannot be read, the marker alone is the truth and `stage` reads `ingest-running`. `running` is true exactly when the marker is present. `restate: { service: "KgRefresh", key } | null` names the workflow to look up in the journal, the key of the Restate UI link `/ui/workflows/KgRefresh/<key>`: the in-flight marker's `triggerId`, else the last refresh's `dispatchId`, else `null` (records written before this field carry none). `flyMachine` is the `kg-refresh` Fly machine profile the next refresh will use: `{ cpuKind, cpus, memoryMb, idleTimeoutMs, source }`, with `source` `profile` or `default` (always present for `kg-refresh`, which has a default). `runProfile` is the effective backend's profile: `{ backend, config, source }` with `backend` `github-actions` (its `config` is `{ jobTimeoutMinutes }`) or `fly-machines` (the same config as `flyMachine`), present whenever the effective backend has one — local Docker has none. Every answer without `isError` also carries the same object in `structuredContent`. Recorded exchanges and the argument schema: [contracts/get_kg_status/](contracts/get_kg_status/) (`serving`, `held`, `no-refresh`, `not-configured`). |
| `get_runner_mode` | user | Global runner mode and its source |
| `get_model_settings` | user | Requires `backend` (fly-machines, github-actions, local-docker); returns that runner’s full map as JSON text in the first text item, or defaults before its first save. A second text item holds `{ "allowedKeys": [...] }`: every key an entry may carry, each with its `name`, `description`, `valueType` and `harness`. |
| `get_ab_test_share` | user | Requires `teamKey`. Returns `{ teamKey, every, stages: { planning, implementation, review } }`: the project's A/B test share, where `every` is the project number and each `stages` entry is the number that stage uses (a stage with no number of its own uses the project number). Row 2 gets one new issue in every `every` new issues (2 is 50/50, 10 is 90/10; absent means 2). Unknown project: `isError: true`, `mapping-not-found`. |
| `get_runner_backend` | user | A backend's deployment-wide settings from the `RunnerBackend` object: `backend` (`fly-machines` gives `{ app, region }`; `github-actions` gives `{}`), or `null` before anything was stored |
| `get_pipeline_schedule` | user | A pipeline's schedule from the `PipelineSchedule` object: `pipeline` (`kg-refresh`) gives `{ pipeline, schedule, nextOccurrence }`. `schedule` is `null` when none was set and the pipeline has no default (a pipeline with a default answers `null` only until the first `check` stores it); `nextOccurrence` is `null` when the schedule is off. With no KG composition bound (no KG source repo) it answers without calling the object, adding `available: false`. Every answer without `isError` also carries the same object in `structuredContent`. Recorded exchanges and the argument schema: [contracts/get_pipeline_schedule/](contracts/get_pipeline_schedule/) (`default`, `none`, `not-available`, `invalid-args`). |
| `list_projects` | user | Every project mapping with its settings, minus `extraEnv` |
| `get_project_binding` | user | The binding a skill needs for its own project — team key, repo, default branch, `tracker: { kind, team }`, the effective pickup label (the live ADR 022 settings row, not a hardcoded default; `null` for a mapping whose tracker isn't Linear, since the setting is a Linear-only row and a Jira or filesystem tracker's pickup signal is its own `AI-Implement-Status` field), and `kg: { present, orchestratorUrl, sourceRepo, baseRepo, searchTool }`. In base mode `kg.sourceRepo` is `null`; `kg.present` stays `true` for a usable base source. `kg.*` reflects orchestrator-wide config (`KG_SOURCE_REPO`, the `kgBaseRepo` setting, `RUNNER_CALLBACK_BASE_URL`), not the mapping — the KG is one graph, not per-project. Pass `repo` or `team` to select one project, returned as a single object; omit both to list every configured mapping, as an array — there is no per-caller filtering. An unmatched `repo` or `team` answers `isError: true` rather than falling back to every mapping. Never includes `extraEnv` or a token. |
| `list_in_flight_jobs` | user | Dispatching or running jobs with elapsed time and machine ID |
| `get_session_machine` | user | One session machine from the Fly Machines API by issue identifier or machine ID: state, memory size (`guest.memoryMb`), exit event (`oomKilled`, `probableOom`, signal, code), optional `logLines`. A destroyed machine answers `state: "destroyed"`, not an error |
| `get_run_details` | admin | One run’s stored steps and Restate call and journal metadata, by jobId or dispatchId; stepId reads redacted inputs and outputs. Without `stepId` the reply also has `modelCalls`: one entry for each `model_invocation_attribution` row of the job’s dispatch id (`kind`, `stage`, `model`, `status`, `durationMs`, `costUsd` and `providerUse`, the OpenRouter provider rows with status and error text, `null` when the call has none; `[]` for a job with no dispatch id), in stored row order, which is not always the order of the calls. With `stepId` the reply is unchanged. A planning run's pre-plan study ([AII-2524](https://linear.app/eudoxus/issue/AII-2524)) is the `planning-study` step: `stepId: "planning-study"` reads its record, `calls`, the final `list`, and one `{ query, results: [{ iri, title }], failed? }` per search in order. `results` holds only the rows that reached the study's next prompt, and `failed: true` marks a search that threw or gave an error answer, so an empty `results` with `failed` is not a search with no results. A run with no study has no such step. kg-refresh has no stored steps; use `get_kg_status`. |
| `get_fly_setup` | admin | Live Fly sessions setup and secret names by group (secrets grant accepted) |
| `list_session_machines` | user | Newest session machines (default 10) with state, `memoryMb`, `oomKilled`, and the matching issue |
| `list_dispatch_reservations` | user | Every held (unreleased) dispatch reservation: dispatch id, team, issue identifier, phase, backend, lifecycle owner, age, and its job row's status and conclusion (null without a job row). The rows a deploy drain waits on. Also `GET /api/dispatch-reservations` (admin session). |
| `get_issue_dispatch_status` | user | In-flight and dedup state plus recent dispatches for one issue, its dispatch breaker per phase (`breakers`: failures, last conclusion, `parked`, the project; a conclusion a setup fault explains, such as `workflow_dispatch_not_found`, sets `configurationProblem` and names `setupChecks`, the ones the last setup-check run shows failing for the project, otherwise every check that can cause it), and that project's setup-check rows needing attention in the last run (`projectSetupChecks`: id, title, state; `null` with no project or no stored run). The breaker is found by the identifier its writers recorded (`breakersForIssue`), and also by the issue ids its dispatch rows and dedup row name, for rows written before the identifier was kept |
| `list_parked_issues` | user | Every issue the dispatch breaker has parked, newest park first, as a top-level JSON array: `{ identifier, title, teamKey, repo, phase, failures, lastConclusion, lastFailureAt, parkedAt, issueId }`. A park stops dispatch for that phase until someone unparks it; a value the orchestrator does not know is null. Optional `teamKey` keeps only rows whose breaker row recorded that project (a row with no recorded project appears only in the unfiltered list; an unknown key gives `[]`). Clear a park with `unpark_issue`, but fix its cause first or the issue parks again. Shares its list with the admin page's `GET /api/parked`. |
| `get_issue_report_card` | user | Per-pass telemetry, totals, approval and merge state for one issue. `merge` is null without a capture row; otherwise it contains `prNumber`, nullable `mergeCommitSha`, `headSha`, `additions`, `deletions`, `changedFiles`, and `size`. It uses the issue’s own newest capture by `merged_at`, including unmeasured captures. `size` is null if any size input is null; with lines = additions + deletions, it is `small` when lines <= 90 and files <= 4, `large` when lines > 260 or files > 8, and `medium` otherwise. Legacy captures retain the object with null values for missing metadata. Each run always includes `postPushReview: { approved: boolean; iterations: number; fixPasses: number; terminationReason: string or null; findings: Record<string, number> }` or `null`, read from the exact `post-push-review` step of its job regardless of phase. It is null when the row is absent, outputs are malformed JSON or not an object, or approval/iterations are not boolean/number. Review iterations are separate from feedback-loop iterations; `fixPasses` is stored `forcePushedRevisions` (0 unless numeric), `terminationReason` is null unless text, and `findings` counts text severities in `internalFindings` (empty when absent or not a list; entries without text severity are ignored). Each run adds `abTests: Array<{ stage, row, reason? }>` from its stored dispatch records (an empty array with no record or dispatch id), and `invocations: [{ stage, provider, model }]` from stored invocation rows in recorded order, including fallback calls; empty when no invocation exists. `totals.costUsd` is reported cost only; `totals.estimatedCostUsd` is the separate estimated cost summed over calls with unavailable reported cost (null when none can be estimated), and `totals.unpricedCalls` counts unavailable-cost calls that cannot be estimated (a missing model price, missing input/output tokens, or a price tier that may apply without per-request usage). `totals.listPriceCostUsd` is the OpenRouter list-price estimate of every call, reported or not (null when no call has one); `totals.listPriceMissingCalls` counts calls with no price row or no token totals, and `totals.tierUnknownCalls` counts calls that may reach a price tier without per-request usage, with the same meanings as in `get_fleet_report`. Estimates use current ModelPrices rates and token/cache counts, including a price row's tier when the call records per-request usage; see the estimate state table under `get_fleet_report`. Missing legacy invocation rows cannot be counted. Each run carries `restate: { service, key } | null` (`KgRefresh` for a kg-refresh row, `PlanningRun` for planning, `ReviewFixAttempt` for a Restate-owned review-fix row; `null` otherwise or without a dispatch id) — it is the key of the Restate UI link `/ui/workflows/<service>/<key>`. |
| `get_fleet_report` | user | Per-repo outcomes over a look-back window |
| `get_reviewer_scorecard` | user | Per-source finding counts: total, fixed (resolved with explicit fixed disposition), rejected, deferred, ignored (resolved without fixed evidence, or open on a PR confirmed merged by merge capture), rejectedRate (rejected / total). Optional `args.days` (non-negative, default 30) and `args.repo` (exact match); inclusive first-seen window through now. Active open findings count only in total. No paging; one JSON text block containing an array, empty when no findings match. Sources are channels, so GitHub thread findings do not distinguish Codex from people. |
| `get_deploy_posture` | user | Autodeploy, deploy hold, running-vs-head commit, runner-channel state, and `selfDeploy`: the `SelfDeploy.status()` record (`deployId`, `phase` `draining`/`applying`/`verifying`/`succeeded`/`failed`/`cancelled`, `target`, `requestedBy`, `startedAt`, `finishedAt`, `reason` `drain-timeout`/`apply-failed`/`verify-timeout`/null), or `null` when no deploy was recorded or the object could not be read. Every other field, including `deploy.held` and `deploy.lastOutcome`, is unchanged. Recorded exchanges: [contracts/get_deploy_posture/](contracts/get_deploy_posture/) (`draining`, `succeeded`, `failed`). |
| `get_review_fix_attempt` | admin | Status envelope for one Restate review-fix attempt: `{ status: "ok", attempt }`, `{ status: "not_found" }`, or `{ status: "unavailable" }`. The `attempt` preserves `evidenceComplete`, `terminationConfirmed`, cycle summaries, owner, execution, deadline, pending-feedback, snapshot, and state from the injected review-fix facade. |
| `get_review_fix_activity` | admin | Status envelope for one page of Restate review-fix activity: `{ status: "ok", page }`, `{ status: "not_found" }`, or `{ status: "unavailable" }`. Arguments are `attemptId` (1..128 chars, `^[A-Za-z0-9][A-Za-z0-9._-]*$`), optional `pageSize` 1..500 (default 100), and optional `cursor: { producerId, sequence }` with the same ID shape for `producerId` and a non-negative safe-integer `sequence`. The page preserves events, `nextCursor`, and `truncated`. |
| `get_project_stage_settings` | admin | Read-only; strict args: `{ teamKey: string }`. Returns stored `teamKey`, `agentMode`, `revision`, and `stages` including `abTest`, `fallbackAccountProfileId` and all other stored stage fields. Absent stages/fields remain absent; no defaults are merged. With no project configuration, mode is `legacy`, revision is `null`, and stages is absent. Unknown team: `isError: true`, `mapping-not-found`. `accounts` lists only `profileId`, `agent`, `provider`, `authMode`, `status` (active/disabled/archived); excludes identity text, credentials and references. Also reachable with the control plane's `projects` grant (`orchestrator:projects`). Recorded exchanges and the argument schema: [contracts/get_project_stage_settings/](contracts/get_project_stage_settings/). |
| `get_chatgpt_plan_status` | admin | Read-only; strict args: `{ profileId: string }`. Returns the state of a `codex-subscription` account: `connected`, `email`, `secondsLeft` and `lastRefresh`; never a token. `lastRefresh` is `unknown` (the refresher could not be read), `never run`, or the last outcome of the refresher. `connected: false` also covers a record that cannot be read. `secondsLeft` is negative for an expired access token. Refusals, each `isError: true` with `structuredContent.refused`: unknown profile, `account-profile-not-found` (404); another auth mode, `not-a-chatgpt-plan-account` (400). A failed read answers `could-not-read-the-status`. Also reachable with the control plane's `projects` grant (`orchestrator:projects`). Recorded exchanges and the argument schema: [contracts/get_chatgpt_plan_status/](contracts/get_chatgpt_plan_status/). |
| `list_job_accounting` | user | One page of finished-job accounting records for the BuildDown control plane, oldest change first ([AII-1564](https://linear.app/eudoxus/issue/AII-1564), [AII-1566](https://linear.app/eudoxus/issue/AII-1566)). Arguments: optional `cursor: { changedAt, dispatchId }`, `pageSize` 1..200 (default 100) and `includeUnsettled` (boolean). Returns `{ records, nextCursor, oldestRetainedCompletedAt, prunedThrough }`; `nextCursor` is null when the page was not full. One record per `dispatch_log` row with `completed_at` set plus one per finished Restate review-fix attempt with no `dispatch_log` row (old rows without a `dispatch_id` get `log-<id>`). Records page by `(changed_at, dispatch_id)`: `changed_at` (epoch ms, set by SQLite triggers) moves when a column a record shows is written (status, conclusion, `completed_at`, PR, issue, compute) and when an invocation row or runner report arrives, but not on bookkeeping writes such as `notified_at`, and only when a served value actually changes: a write that stores the same values (a poll that re-records compute times already set) leaves it alone. A repeated terminal status write does move it, because `updateJobStatus` rewrites `completed_at` each time (harmless: the record is served again). **A job that changes after it was served is served again with a newer `changedAt`: the newest copy of a job replaces older ones**, keyed by `dispatchId`. A record is returned 10 minutes after its last change, unless the call sends `includeUnsettled: true`, which skips that wait (role and operation stay `user` / `read`). **Only a caller about to lose the orchestrator should send it** — the control plane's final pull before a Delete. Records served this way may still change; if the consumer pulls again it replaces them by `changedAt`, and it should not keep the `nextCursor` of an unsettled pull as its steady-state cursor, since a write that settles behind it would be skipped. The page is sent as compact JSON (`JSON.stringify`, no indentation) to keep it small. One compact invocation is about 300 characters, so a full page of jobs with many invocations can still pass the consumer's 2 MiB body limit (100 jobs × 200 invocations is about 6 MB); the control plane then asks again with half the page size, and one job of 200 invocations (about 60 KB) always fits. A job whose dispatch id is not one of the formats below is not served at all (it could not be paged past), and neither is a job whose `completed_at`, `changed_at` or `dispatched_at` is above 8.64e15. A record holds dispatch id, phase, status, conclusion, `lifecycleOwner` (`legacy` or `restate`; `legacy` when no admission row exists), times, `changedAt`, issue, PR, `pushedShas` (null = never reported), `usage`, every invocation (stage, agent, provider, model, `kind`, `turns`, `durationMs`, `requests`, tokens, cache tokens, `costUsd`, `costStatus` `reported`/`unavailable`, `attempts`) and compute (backend, CPU kind, CPUs, memory, start, stop). `kind` is one of `plan`, `plan-study`, `plan-check`, `implement`, `post-push-fix`, `in-loop-review`, `post-mortem`, `post-push:<reviewer id>` or `roll-up:<reviewer id>`; `turns` and `durationMs` come from what the harness reported, and `requests` is the number of stored per-request usage rows. Each of the four is null when its stored value is absent or of the wrong type; the per-request usage rows themselves are never served. `usage` is `reported` only when the runner's `invocations` list arrived whole (the result carried it, neither the runner nor the orchestrator dropped any, every record was stored), `partial` when invocation rows exist without that (a pre-deploy job with only the legacy single row, an older runner, dropped records, the runner reported dropped records (`invocationsDropped` in its result: malformed records or more than the 200-record cap) — the cost may be too low), and `unknown` when none exist; never read an empty `invocations` list as $0. A review-fix attempt reports backend `github-actions` with its `created_at` / `completed_at` as start and stop (queue time included; [AII-1336](https://linear.app/eudoxus/issue/AII-1336/allow-restate-review-fix-on-fly-machines-and-local-docker) must record the machine size for attempts when review-fix moves to Fly). `dispatch_log` keeps a finished row for 7 days after its last change (`changed_at`, else `completed_at`) regardless of the 500-row cap. Deleting a finished row stores the newest `(changed_at, dispatch_id)` ever deleted in `job_accounting_pruned` and deletes its invocation and report rows; every page returns it as `prunedThrough` (null when no finished row was pruned), so a consumer whose cursor is behind it knows records may be missing. `oldestRetainedCompletedAt` is information only. No secrets, prompts, review text or credentials are in the output. Recorded exchanges for every case (first page, next page, short page, empty, changed again, partial usage, pruned, final pull, invalid args) are in [contracts/list_job_accounting/](contracts/list_job_accounting/); each file is `{ request, status, response }` — the request body, the HTTP status, and the exact response body the route returns, MCP envelope included (the page is the compact JSON string in `content[0].text`; `invalid-args` records the route's `isError` answer for an argument the schema rejects). `src/__tests__/job-accounting-contract.test.ts` fails when a response differs, and `UPDATE_CONTRACT_FIXTURES=1` rewrites them. The request rules are published as [contracts/list_job_accounting/args.schema.json](contracts/list_job_accounting/args.schema.json), the JSON Schema of the argument schema (`z.toJSONSchema`); the control plane validates every request against it, and the same test fails when it differs from the code. The response limits are published as [contracts/list_job_accounting/record.schema.json](contracts/list_job_accounting/record.schema.json), the JSON Schema of one record (`z.toJSONSchema`): every string is cut to `RECORD_TEXT_MAX` = 2,000 characters (UTF-16 units) before it is served, `invocations` holds at most 200 entries, and the same test fails when the file differs from the code. Every field's rule is decided and published: no string holds a NUL (`\u0000` is removed before the cut, and the schema's text `pattern` forbids it); `dispatchId` (the cursor's too) matches one pattern, `^(?:<UUID>|log-<n>|reviewfix-<64 hex>(?:-<1..999>)?)$` (a lowercase `crypto.randomUUID()`; `log-<n>` for a legacy row, `n` 1..16 digits with no leading zero; `reviewfix-` and a SHA-256 hex digest, with an optional `-<1..999>` suffix for a re-admission), at most 78 characters, and the key query applies the same rule with `GLOB`; every time is an integer from 0 to 8.64e15 (`MAX_TIME_MS`, the JavaScript `Date` limit), and a nullable time above it (`compute.startedAt`, `compute.stoppedAt`) is served as null; `costUsd` is a number with 0 <= cost < 1e15 or null (a cost outside it is served as null with `costStatus: "unavailable"`); token counts, `cpus`, `memoryMb` and `pr.number` are non-negative integers or null (a stored value that is not one is served as null); `kind` is text cut to `RECORD_TEXT_MAX` with NULs removed like every served string, or null when the stored value is not a string; `turns`, `durationMs` and `requests` are non-negative integers or null (a stored value that is not one is served as null; an empty stored `requestUsage` list is `requests: 0`, and only its length is read); `attempts` is an integer of at least 1 (a stored value that is not one is served as 1); `oldestRetainedCompletedAt` and `prunedThrough` follow the same rules, and are null when above them. A job stored with more than 200 invocation rows is served with the first 200 by stored order and `usage: "partial"`, even when the runner's report was complete — the limit is enforced where the record is served. [contracts/list_job_accounting/boundary-records.json](contracts/list_job_accounting/boundary-records.json) holds the records `listJobAccounting` serves from a seed at every limit (5,000-character title with a NUL and an astral character, 250 invocations, a PR number of 2^40 with a call carrying a kind, turns, duration and two request rows, a review-fix attempt, a legacy row with a null `dispatch_id` served as `log-<n>`, the longest id of 78 characters, a time at 8.64e15, a cost of 0 and a cost of 999999999999999) as `[{ "case": "...", "record": {...} }]`; the same test keeps it equal to the code, and the consumer stores every one of them in its tests. The control plane copies those files, so change them on purpose. |
| `list_open_pulls` | user | No arguments (`{}`). Returns a top-level JSON array, one entry per open PR in every mapped repository: `{ teamKey: string | null, repo: string, pr: { number, url, headRef, baseRef, openedAt, draft, role? }, issue: { identifier, title: string | null, url: string | null } | null, lastJob: { phase: string | null, status, conclusion: string | null, finishedAt } | null, workflow?: { state: "active" | "settled", reason }, tracked: boolean }`. `pr.role` is `"implementation"` or `"roll-up"`; the key is absent for a pull request with no link. `workflow.state` is `active` when work remains and `settled` when it does not; `workflow` is absent when the orchestrator has no verdict. Times are epoch ms. GitHub lists are cached for 60 s; a failed refresh serves the last good repository copy only while it is less than 5 minutes old, otherwise the whole call fails. Recorded exchanges (`empty`, `github-unavailable`, `tracked-active`, `tracked-settled`, `untracked`) are in [contracts/list_open_pulls/](contracts/list_open_pulls/); `src/__tests__/open-pulls-contract.test.ts` fails when a response differs and `UPDATE_CONTRACT_FIXTURES=1` rewrites them. |
| `list_issue_statuses` | user | No arguments (`{}`). Returns a top-level JSON array, one entry per in-scope issue: open issues matching the pickup query in any state, plus merged and failed issues from the last 7 days. States: `ready`, `planning`, `awaiting-approval`, `plan-approved`, `implementing`, `pr-ready`, `merged`, `failed`, `unknown`; Linear and filesystem never report `awaiting-approval`. Breaker parks mark nonmerged issues failed, and jobs supply missing failure phase and newer `changedAt`. `changedAt` is the tracker’s last-updated time or a newer job time (epoch ms). Tracker reads are cached for 60 s; a failed refresh serves the last good team copy only while it is less than 5 minutes old, otherwise the whole call fails. Recorded exchanges (`empty`, `every-state`, `tracker-unavailable`) are in [contracts/list_issue_statuses/](contracts/list_issue_statuses/); `src/__tests__/issue-statuses-contract.test.ts` fails when a response differs and `UPDATE_CONTRACT_FIXTURES=1` rewrites them. |

Reads, KG (handlers on the same service, each `role: user`, each calling the bound `MemoryProvider.callKgTool`; listed only when a provider is configured and declares the capability): `kg_hybrid_search`, `kg_search`, `kg_semantic_search`, `kg_neighbors`, `kg_path`, `kg_provenance`, `kg_repo_history` (commits and merged PRs by branch, date range, PR number; gated on `provenance`; optional in the health probe, so an older sidecar without it answers with its own unknown-tool error). The sidecar's own result is returned verbatim as JSON text in `content[0].text`, `degraded` flag included. A result the sidecar itself marks `isError: true` is still a successful tool call: its JSON text carries that `isError`, the answer has no `structuredContent` and no top-level `ok` field (`ok` exists only on the internal `MemoryProvider.callKgTool` outcome, never on the public answer). The tool's own `isError: true` means the call failed — no provider, an unsupported capability, or a sidecar JSON-RPC error or transport failure, whose message is the error text. `kg_hybrid_search` also carries the adapted rows in `structuredContent` as `{ results: [{ iri, type, title, snippet }] }` when the sidecar's answer parses and is not an error (`src/kg-search-answer.ts`). Recorded exchanges and the argument schema for `kg_hybrid_search`: [contracts/kg_hybrid_search/](contracts/kg_hybrid_search/) (`ok`, `empty`, `sidecar-error`, `no-provider`).

Writes, declared:

| Tool | Role | Does |
| -- | -- | -- |
| `trigger_kg_refresh` | admin | Same as `POST /api/kg/refresh`: preflight, then dispatch the refresh rail. Answers accepted (202), already-running (409), or the named preflight refusal (422). There is no dry-run and no trigger-time accept: `dryRun: true` and `acceptNewBaseline: true` are refused with the error `option-removed` (`false` is ignored). A shrink holds the run at a decision gate; decide it with `decide_kg_refresh`. Optional `ref` string argument: dispatch the runner against that branch instead of the KG source repo's default branch, to run the rail against a PR head. |
| `decide_kg_refresh` | admin | Decides the current in-flight KG refresh; takes `action` `accept` or `cancel` and an optional `triggerId` (the hold being decided; the admin page passes the hold it shows, and a mismatch answers `no-decision-open`; omitted, the run is the one `KgRepo.status()` reports, so a past run cannot be decided). The actor is the caller's email. `accept` lands the snapshot held at the decision gate; `cancel` drops it. Answers `{ decided }` at the gate, error `no-refresh-in-flight` with no run, `no-decision-open` for `accept` when no hold is open or for any call whose `triggerId` does not match the hold, `accept-blocked` when the accept is refused, and `past-merge` for a `cancel` once the merge has started (the run then finishes; a `cancel` after an `accept` but before the merge finds no hold open: with no `triggerId` it stops the run through the fallback below and answers `{ cancelled: true }`, and with a stale `triggerId` it answers `no-decision-open`). A `cancel` with no `triggerId` when no hold is open stops the in-flight run through the fallback and answers `{ cancelled: true }`. The admin page calls it through `POST /api/tools/decide_kg_refresh`. |
| `set_kg_base_settings` | admin | Stores the optional `graphLabel` base-mode setting; null or empty clears it, omission preserves it. Returns the stored value, missing base rows, boot source and `restartNeeded`. No fields reads without writing. A Graph label change applies when the next refresh builds its envelope, with no orchestrator restart; `restartNeeded` reports a change to the resolved source against the source captured at boot. The tool does not restart. |
| `set_kg_graph_source` | admin | Changes which graph answers the `kg_*` tools, but the image decides the source: `{ source: "sidecar" \| "stardog_run" }` must match it or be refused. On a local graph image (`/app/kg/.base-only` absent), `stardog_run` is refused with `local-graph-image` — “This image has a local graph. The local graph is the only graph source on this image.” — after the lock answer and before the values check, the test query, the save and the restart, so no query is billed and nothing changes. On the Stardog image, `sidecar` is refused with `no-sidecar-graph` — “This image has no local graph. Stardog is the only graph source on this image.” See [kg-architecture.md](kg-architecture.md#graph-source-types). The switch holds the KG refresh lock for its whole test, save and restart: while a refresh or a decision hold owns it the answer is `refresh-in-flight`, and a second switch answers `switch-in-flight`; neither waits or runs an effect. Without a refresh rail the switch still uses one fixed `KgRepo` key. On the Stardog image, `stardog_run` first refuses with `no-stardog-query-code` when the image has no `kg_query/stardog_search.py`, before the values check and before the test query. `stardog-values-missing` means Stardog was selected without a stored database, a namespace, or a credential (a stored token or [password mode](kg-sidecar.md#serving-from-a-remote-store)). In token mode the namespace must be stored; in password mode an empty one [defaults from the database name](kg-sidecar.md#serving-from-a-remote-store). The `local-graph-image`, `no-stardog-query-code`, `stardog-values-missing` and `no-sidecar-graph` refusals carry a message. On the Stardog image, `stardog_run` first sends **one real COUNT query** with the stored values inside one journaled step, retrying for up to 6 minutes (pause 15 s, each try bounded at 30 s) so a sleeping endpoint can wake; each try is billed. In password mode, a query address that is not a valid HTTPS URL stops the test at once. Only a passing test saves the graph-source row and restarts the sidecar. A test that never passes answers `{ switched: false, error }` and changes nothing. `sidecar` saves and restarts with no test. Success: `{ switched: true, source, triples? }` (`triples` only for `stardog_run`). The restart starts a sidecar that did not start at boot and installs a probed provider, so the next `/mcp` `tools/list` lists the `kg_*` tools with no orchestrator restart. If the restart cannot prove a serving sidecar (no URL, unreachable, or no `kg_*` tools), it answers `{ switched: false, error: "sidecar-restart-failed", message }` and logs `failed`; the row was already saved, and `message` says so. There is nothing to undo. A switch can take up to ~8 minutes: the caller sends an `Idempotency-Key` and, on the client's 60 s `503`, repeats the same call with the same key (at most 10 times); a repeat attaches to the first invocation and does not test, save or restart again. The admin page calls it through `POST /api/tools/set_kg_graph_source`. |
| `set_runner_mode` | admin | Same as `POST /api/runner-mode`'s mode update: forces (or restores) the global execution path. Accepts every value of `VALID_RUNNER_MODES` (`default`, `gha`, `fly`, `local`), validated by the action, not the tool; `local` is a developer-machine mode the admin UI's buttons do not offer. |
| `set_fly_machine_profile` | admin | Sets a pipeline's Fly machine profile on the `FlyMachineProfile` Restate object: `pipeline` (required, e.g. `kg-refresh`), plus `cpuKind` (`shared`, `performance`), `cpus` (1, 2, 4, 8, 16), `memoryMb` (256-65536), `idleTimeoutMs` (at least 60000). Given fields merge into the stored profile and the merged result is validated (`performance` needs 2048 MB per CPU); an invalid value answers 400 naming the field. Returns `{ config, source }`, where `source` is `profile` (set by an admin) or `default` (the built-in default). Applies to the next run, not one in flight. The old `set_kg_fly_machine` settings row is seeded into the object once at boot, then deleted. |
| `set_run_profile` | admin | Sets a pipeline's run profile on one backend: `pipeline` (required, e.g. `kg-refresh`), `backend` (`fly-machines` writes `FlyMachineProfile`, `github-actions` writes `GhaRunProfile`), and `patch`, a partial config merged into the stored profile. `fly-machines` takes the fields of `set_fly_machine_profile`; `github-actions` takes `jobTimeoutMinutes` (an integer 10 to 360, sent as the `job_timeout_minutes` dispatch input). An unknown field or invalid value answers 400. Returns `{ config, source }`. Applies to the next run, not one in flight. `set_fly_machine_profile` is a thin alias for the `fly-machines` backend. |
| `set_model_settings` | admin | Requires `backend`, nonempty `model`, and object or null `entry`; saves or removes one model and returns the runner’s full map as JSON text. Missing or unknown backend, empty model, and extra arguments (including the old settings argument) are refused before the handler runs with Restate ingress 400; the doors show that error as an isError envelope. Entries that fail checkModelSettings return the JSON 400 envelope. `entry` also accepts JSON text that parses to an object or null; invalid JSON or any other parsed type returns a JSON 400 envelope without saving. A successful save adds a second text item, `{ "results": { "<key>": { "status": ..., "reason"?: ... } } }`, with one result per key of the saved entry and one dotted result `<key>.<name>` for each nested name of `codexConfig` or `turnLimits` (unknown keys read `unsupported` with reason `unknown_setting`); a top-level key that contains a dot is refused with a 400 envelope because dotted names are reserved for nested results; a removal (`entry: null`) and every 400 envelope answer with one text item. Also reachable with the control plane's `projects` grant (`orchestrator:projects`). |
| `set_ab_test_share` | admin | Requires `teamKey` and `every`, a whole number from 2 to 10, and an optional `stage` (planning, implementation, review). Saves the project's A/B test share and returns `{ teamKey, every, stages: { planning, implementation, review } }`. With `stage`, it saves that stage's number only; with no `stage`, it saves the project number and sets all three stages. `every` in the answer is the project number, not the number in the call. Row 2 gets one new issue in every `every`; 2 is 50/50 and 10 is 90/10; it applies to new issues only. Values outside 2 to 10, non-integers, an unknown `stage` and extra arguments are refused before the handler runs with Restate ingress 400. Unknown project: `isError: true`, `mapping-not-found`. Also reachable with the control plane's `projects` grant (`orchestrator:projects`). |
| `set_runner_backend` | admin | Sets a backend's deployment-wide settings on the `RunnerBackend` Restate object: `backend` (`fly-machines`, `github-actions`) and `patch` (`app`, `region` for `fly-machines`; no fields for `github-actions`). Given fields merge into the stored state; an unknown backend or field answers 400. No secret is accepted. The Settings page writes through this tool. |
| `set_pipeline_schedule` | admin | Sets a pipeline's daily schedule on the `PipelineSchedule` Restate object: `pipeline` and `patch` (`enabled`, `time` as `HH:MM`, `zone` as an IANA name). Given fields merge into the stored schedule; a bad time or zone, an unknown pipeline, or an unknown field answers 400 naming the field, and nothing is stored. The Knowledge Graph Pipelines page writes through this tool. |
| `start_deploy` | admin | Starts a self-deploy of this orchestrator through `SelfDeploy.start`; also reachable with the control plane's `orchestrator:deploy` token ([AII-1612](https://linear.app/eudoxus/issue/AII-1612)). Request: `POST /api/tools/start_deploy` with body `{ "args": { "branch": "testing" \| "main", "requestedBy": string (1..200 characters) } }`; no other argument is accepted (an unknown key or another `branch` is the route's 400 `isError`). Success: `{ deployId, commit, image, alreadyActive }`. **Reads shared `SelfDeploy.status` first: during `draining`, `applying` or `verifying`, returns the active deploy immediately with `alreadyActive: true`, without calling or queueing `SelfDeploy.start`.** When no deploy is active, calls `SelfDeploy.start`, which retains its own `alreadyActive` check for concurrent callers that pass the status pre-check together. `SelfDeploy.start` sets the self-deploy hold, except with the option `buildOnFly` on, where the images build first with no hold and the hold is set when the build ends (`selfDeploy.phase` is `draining` throughout); a retry during a drain reads shared status and answers `alreadyActive: true` with the same `deployId`. A refusal is one fixed code as the error text (`isError: true`, not JSON): `image-not-published` (never with `buildOnFly` on), `head-unknown` or `not-configured`; a caller without the admin role or the deploy grant gets `forbidden: start_deploy requires the admin role`. A human `user` and a token with only `orchestrator:read` are refused. It is a write: it carries an idempotency key, so two calls with one key and no active deploy run `SelfDeploy.start` once. Progress is `get_deploy_posture`'s `selfDeploy`, which also answers during a hold (`selfDeploy.phase` is `draining` while the deploy drains). Recorded exchanges (`started`, `already-active`, `image-not-published`, `read-scope-refused`, `invalid-args`) are in [contracts/start_deploy/](contracts/start_deploy/), the request rules in [contracts/start_deploy/args.schema.json](contracts/start_deploy/args.schema.json); `src/__tests__/deploy-tools-contract.test.ts` fails when a response differs and `UPDATE_CONTRACT_FIXTURES=1` rewrites them. |
| `set_builddown_access` | admin | Grant-only control-plane access switch; requires `orchestrator:access`. See the contract below. |
| `deliver_github_webhook` | admin | The BuildDown control plane hands the orchestrator one GitHub event it received at its own single App webhook ([AII-2181](https://linear.app/eudoxus/issue/AII-2181)). Request: `POST /api/tools/deliver_github_webhook` with body `{ "args": { "event": string, "deliveryId": string, "payload": object } }` (strict; the event name, the delivery id, and the parsed JSON body, exactly what the HTTP route reads from the `x-github-event` and `x-github-delivery` headers and the body). **Grant-only:** the caller must hold the `webhooks` grant (`orchestrator:webhooks` scope); a human `user` or `admin`, and `systemCaller()`, are refused, because there is no HMAC check. The handler calls `dispatchGitHubEvent` with the same dependencies the HTTP route passes, resolved fresh for every call, so a forwarded event behaves like a direct webhook including live settings changes. No de-duplication of its own: a forwarded review event whose review-fix ingress already recorded it is reported `duplicate`. Answers a JSON object as the text: `{ "status": "handled" }`, `{ "status": "ignored", "reason" }`, `{ "status": "duplicate" }`, `{ "status": "not in builddown mode" }` (when `GITHUB_TOKEN_SOURCE` is not `builddown`: nothing is handled, so a migration does not process each event twice), or `{ "status": "unavailable" }` (the control plane should retry). Classified by the dispatch's HTTP `code`, not its `status`: every `code` 500-599 (including the KG PR-check enqueue 502) is `unavailable`; a `code` 400-499 is a typed `isError` `webhook-dispatch-failed: <code> <body>`. A serialized `args` over 1 MiB of UTF-8 is a typed `isError` `payload-too-large`. The `not-builddown-mode` check runs before dispatch; the size check runs before it. Recorded exchanges (`handled`, `ignored-unmapped-repo`, `duplicate`, `unavailable`, `unavailable-502`, `not-builddown-mode`, `too-large`, `forbidden`) and [contracts/deliver_github_webhook/args.schema.json](contracts/deliver_github_webhook/args.schema.json) live under [contracts/deliver_github_webhook/](contracts/deliver_github_webhook/); `src/__tests__/deliver-github-webhook-contract.test.ts` fails when a response differs and `UPDATE_CONTRACT_FIXTURES=1` rewrites them. `too-large.json` intentionally records the full over-1-MiB request verbatim: the control plane replays the fixture as-is, so trimming it would no longer exercise the size cap. |
| `import_environment_credential` | admin | Import the orchestrator environment credential as an account profile; leaves stage defaults unchanged. |
| `set_project_run_limit` | admin | Same as the `maxInProgressAiIssues` update of `PATCH /api/mappings/<teamKey>`. |
| `pause_project` | admin | Same as the `paused` update of `PATCH /api/mappings/<teamKey>`. |
| `add_model_account` | admin | Strict args: profileId, identity, agent, provider, authMode. Creates an active profile using the admin API validation. No extra fields or credentials; set keys with **Set key** on /admin#models. Success carries `structuredContent` with the created account (`profileId`, `identity`, `agent`, `provider`, `authMode`, `profileStatus`); a caller must not depend on its `revision` or `account`. Refusals are `isError: true` with `structuredContent.refused`: an existing `profileId` (409), an unsupported agent, provider and authentication combination (400). Also reachable with the control plane's `projects` grant (`orchestrator:projects`). Recorded exchanges and the argument schema: [contracts/add_model_account/](contracts/add_model_account/). |
| `update_model_account` | admin | Strict args: `profileId` (string, required), `identity` (string, optional: the new name), `status` (optional: `active`, `disabled` or `archived`); no other field is accepted. Changes the name or the status of a model account with the same code as `PATCH /api/model-accounts/:id`. Every call saves a new revision, also with unchanged values, so a repeated call is not idempotent. `disabled` and `archived` stop the account's use: a project stage that uses the account as its own then fails until the account is `active` again or the stage gets another account. It does not check whether a stage uses the account, and it does not remove a stored credential or a ChatGPT plan sign-in. Success carries `structuredContent` with the changed account (`profileId`, `identity`, `agent`, `provider`, `authMode`, `profileStatus`); a caller must not depend on its `revision` or `account`. Refusals are `isError: true` with `structuredContent.refused`: neither `identity` nor `status` (400, `nothing to change`, nothing written), an unknown profile (404), a value the store refuses, such as an empty `identity` (400). The audit line names `profileId` and `status` (`unchanged` when omitted), never `identity`. Also reachable with the control plane's `projects` grant (`orchestrator:projects`). Recorded exchanges and the argument schema: [contracts/update_model_account/](contracts/update_model_account/). |
| `delete_model_account` | admin | Strict args: `profileId` (string, required); no other field is accepted. Deletes a model account for ever with the same code as `DELETE /api/model-accounts/:id`. Only an archived account that was never used and holds no stored key can be deleted. Success carries `structuredContent` `{ profileId, deleted: true }` and the same JSON as text. Refusals are `isError: true` with `structuredContent.refused`: an unknown profile (404 `account profile not found`), an active or disabled account, an account created from the environment, an account with a stored key, or an account that was used (409, each with its reason). A 404 is also the answer to a repeated call after a success, because the account is gone. The audit line names `profileId`. Also reachable with the control plane's `projects` grant (`orchestrator:projects`). Recorded exchanges and the argument schema: [contracts/delete_model_account/](contracts/delete_model_account/). |
| `set_project_stage` | admin | Strict args: teamKey, stage (planning, implementation, review), optional nullable agent, provider, model, fallbackModel, fallbackAccountProfileId, accountProfileId, invocationTimeoutMs, and optional abTest. `abTest` and `fallbackAccountProfileId` are accepted on implementation, planning and review, and a project may have more than one stage under test; the fallback account follows the admin route's checks. Overlays one stage, preserving other stages and mode; uses the PUT route's lock, readiness checks and stale_inputs refusal. Also reachable with the control plane's `projects` grant (`orchestrator:projects`). |
| `set_project_agent_mode` | admin | Arguments: `{ teamKey: string, mode: "configured" \| "legacy" }` (strict). Changes the project mode without inspection. Success text: JSON `{ teamKey, agentMode }`. Refusals: `isError: true` with bare text `mapping-not-found` or `resolution-failed`. |
| `set_project_execution_mode` | admin | Arguments: `{ teamKey: string, mode: "fly-machines" \| "github-actions" }` (strict). Changes only the project's `execution_mode`; every other mapping field, Extra Env included, is left as stored. Success text: JSON `{ teamKey, executionMode }`. Refusals: `isError: true` with bare text `mapping-not-found`, or `fly-not-eligible: <reason>` when Fly cannot run the project (no sessions app, a bedrock provider, or the GitHub-Actions-only full-access opt-in). Runs in flight keep their backend; the next dispatch uses the new mode. |
| `apply_creation_settings` | admin | Arguments: `{ settings: { "<name>": "<value>" } }` (strict; 1 to 32 names, each matching `^[a-zA-Z][a-zA-Z0-9]{0,63}$`, each value 1 to 64 characters). Applies the creation settings the control plane sends when it creates an orchestrator, and again when an admin presses Apply. Success text: JSON `{ results: { "<name>": { status, reason? } } }`, one entry per sent name, `status` one of `applied`, `unchanged`, `skipped`, `unsupported`, and `reason` at most 64 characters. An unknown name or a bad value is `unsupported` for that name only; the call does not fail as a whole. Idempotent: a second call with the same settings reports `unchanged` where the first reported `applied`. |
| `add_project` | admin | Same as `POST /api/mappings`, the upsert behind the admin UI's New project stepper, but creates only. An existing `teamKey` is refused with `isError: true` and the exact text `project-exists: <teamKey>. Use update_project_settings to change it.`; nothing is saved and no workflow sync starts. Use `update_project_settings` to change an existing project. Also reachable with the control plane's `projects` grant (`orchestrator:projects`); a `service` caller must not send `extraEnv`. Recorded exchanges and the argument schema are in [contracts/add_project/](contracts/add_project/), described under [Project tools](#project-tools). |
| `create_issue` | admin | Creates one top-level issue in a Linear project's team, carrying the pickup label, so the next poll dispatches a job on it. Strict args: `{ teamKey: string, title: string, body: string }` (1–64, 1–200, 0–20000 characters). Also reachable with the control plane's `projects` grant (`orchestrator:projects`). Answers `structuredContent` `{ identifier, url }` and the same object as JSON text. Refusals: `isError: true` with `mapping-not-found` (unknown teamKey, 404) or `tracker-not-supported` (a Jira or filesystem project, 400), neither of which makes a Linear call, `pickup-label-case-mismatch` (409: the only usable pickup label differs in case, so no issue is created), or `label-write-refused` (409: Linear refused to create the pickup label, so no issue is created; a possible cause is that the Linear app is not a member of the team — add it, then retry with a new `Idempotency-Key`). A failed create is **not confirmed** — Linear can create the issue and then fail to answer. The write runs in one journaled `create-issue` step under the one-attempt policy; repeating a call needs the same `Idempotency-Key` (and a new key once an `isError` answer is kept for the old one). Recorded exchanges and the argument schema are in [contracts/create_issue/](contracts/create_issue/), described under [Project tools](#project-tools). |
| `update_project_settings` | admin | Arguments: `{ teamKey: string, settings: object, dryRun?: boolean }` (strict at both levels; `settings` takes every `add_project` setting except `teamKey`, `owner`, `repo`, `extraEnv`, `ticketingProvider` and `ticketingConfig`, derived from the same schema, with `awsRegion` and `referenceRepos` also accepting null to clear). Changes only the named settings and keeps every other stored value; null resets a nullable setting to its default. Runs the admin save's own `buildMappingFromBody` validation, so both doors refuse the same values. `dryRun: true` validates and reports the changes with no write and no sync. Success text: JSON `{ teamKey, dryRun, changed: { <field>: { from, to } } }`, plus `syncJobId` when `defaultBranch`, `workflowFile` or `planningWorkflowFile` changed and a workflow sync started. Refusals: `isError: true` with bare text `no-settings` or `mapping-not-found`, the save's message for a refused value, or `fly-not-eligible: <reason>` when the change would put a project that cannot use Fly on `fly-machines`. Extra Env never appears in the reply or the audit line. Also reachable with the control plane's `projects` grant (`orchestrator:projects`). Success also carries the same object as `structuredContent`, and each of these refusals carries a structured refusal. Recorded exchanges and the argument schema are in [contracts/update_project_settings/](contracts/update_project_settings/), described under [Project tools](#project-tools). |
| `trigger_workflow_sync` | admin | Same as `POST /api/mappings/<teamKey>/sync-workflows`: re-sync the workflow templates for one project. |
| `clear_dispatch_dedup` | admin | Same as `DELETE /api/dedup/<issueId>`: clear a dedup entry so the issue can be re-dispatched. |
| `release_dispatch_reservation` | admin | Release one stuck dispatch reservation (`{ dispatchId, force? }`, reason `cancelled`). Without `force` it releases only when `confirmAdmissionTerminated` confirms the backend run ended (a terminal job row alone is refused, with the job status in the reason, because the planning callback closes the row while the run may still execute), and otherwise refuses; `force: true` releases with no check. An unknown or already-released id answers `nothing_to_release` and changes nothing. The write audit line carries `dispatch=`, `owner=` and `force=`. A Restate-owned row's workflow later answers `not_owner` on its own release and ends. Also `POST /api/tools/release_dispatch_reservation` (the Release button on `/admin#deployments`). |
| `unpark_issue` | user | Unpark by `{ identifier, phase? }`. Resolves the tracker issue ID case-insensitively from the newest dispatch across all repositories; when no dispatch row exists, it falls back to a currently parked issue whose identifier, as `list_parked_issues` shows it, matches case-insensitively (an issue parked before its first dispatch, or one whose dispatch log rows were pruned). Returns `{ identifier, issueId, unparked }`; unknown identifiers return `no dispatch record for <identifier>`, and nonparked issues return `unparked: false` unchanged. Omit `phase` to clear all phases. Audit fields: `identifier=`, `issue=`, `phase=`. |
| `add_access_entry` | admin | Strict args `{ email: string (1–320), role: "user" \| "admin" }`. Adds one address to the sign-in allowlist through `saveAccessEntries`, with the same guards and audit row as the Access page ([AII-2622](https://linear.app/eudoxus/issue/AII-2622)). Admin role, human caller only: a `user` caller is refused by the wrapper (`forbidden: add_access_entry requires the admin role`); a `service` caller never reaches the handler for the same reason (its `user` role fails the role check), and one whose role would otherwise admit it is refused by the machine rule (`forbidden: add_access_entry is not available to a machine caller`). A `system`, access-code or incomplete human identity reaches the handler and is refused with `access-entry-human-admin-required` — a change to who gets in must name a person. A one-time sign-in-link session is refused at the admin route with HTTP 403 (`A sign-in-link session cannot edit the access list`), direct or wrapped in `call_orchestrator_tool`. **Add-only:** it never removes an entry, adds a domain or changes a role, so an address already listed answers `unchanged` with its listed role. When nothing is stored yet it saves the whole environment seed plus the new address, so the handover does not drop the seed. Answers `{ status, email, role }` (`status` is `added` or `unchanged`, the email normalized), also in `structuredContent`. Refusals: `access-entry-invalid-email` (not an email address), `access-list-full` (the 200-entry cap), `access-entry-not-saved` (a lockout guard refused the save — for example an admin admitted only by the BuildDown organization role and by no entry in the resulting list). |
| `set_user_page_grants` | admin | Strict args `{ grant: string[], revoke: string[] }` (each up to 50 keys of 1–64 characters; send both, though the server reads a missing one as empty). Grants and revokes admin pages through `savePageGrants`, the Access page's save path. There is one grant set for every `user`, not one for each person. The arguments are a change, not the full set, so a page named in neither array stays as it is, and two empty arrays write nothing. Admin role, human caller only: a `user` caller is refused by the wrapper (`forbidden: set_user_page_grants requires the admin role`), and a `system`, access-code or incomplete human identity is refused with `page-grants-human-admin-required`. A one-time sign-in-link session is refused at the admin route with HTTP 403 (`A sign-in-link session cannot edit grants`), direct or wrapped in `call_orchestrator_tool`. Answers `{ granted, grantable }`, also in `structuredContent`; `GET /api/access-grants` answers those plus `source` (`default` until a grant set is saved, then `stored`). Refusals: `not grantable: <keys>` (a key that is not in `PAGE_ROUTES`), `page-grants-conflict` (a key in both arrays), and `page-grants-human-admin-required`. |
| `create_admin_sign_in_link` | admin | Strict empty args. Mints a one-time link (`{ link, expiresAt }`, also in `structuredContent`) that opens an ordinary 24-hour admin browser session for the caller's own identity, for an agent that must reach the deployed admin pages with no person present ([AII-2536](https://linear.app/eudoxus/issue/AII-2536)). Refused with `sign-in-link-disabled` unless `ADMIN_SIGN_IN_LINK_ENABLED` was exactly `true` at boot, and `sign-in-link-not-configured` without `OAUTH_REDIRECT_BASE_URL`. Only a `human` caller with role `admin` and a nonempty email, provider and subject may use it: a `user`, `system` or access-code caller is refused with `sign-in-link-human-admin-required`, and a `service` caller never reaches the handler: its `user` role fails the role check (`forbidden: create_admin_sign_in_link requires the admin role`), and one whose role would otherwise admit it is refused by the machine rule above (`forbidden: create_admin_sign_in_link is not available to a machine caller`). The identity fields arrive only in `caller`, never `args`; the code lives 60 seconds, only its SHA-256 hash is stored, and redeeming it at `GET /api/auth/link/<code>` consumes it. There is no settings row, admin UI control or tool that changes the switch: it is for a test orchestrator only, and `.env.example` says so. |

## Tools the control plane calls (a cross-repo contract)

A tool that the BuildDown control plane calls with its `service` token (for example `get_tenant_health`, `get_fleet_report`, `list_job_accounting`) is a contract between two repos. The control plane is built and tested in BuildDownAI/Control-Plane, so a change here can break it with every test green on both sides. The rules and the history are in Control-Plane `docs/cross-repo-contracts.md`. In short, for such a tool:

* **The request:** `POST /api/tools/<name>` with the arguments inside `{ "args": { ... } }`. `handleToolCall` (`src/admin.ts`) reads nothing outside `args`. Document every argument name.
* **The semantics:** write down every rule a consumer depends on: how paging ends (for example a `null` cursor on a page that is not full), what `null` means, units, ordering, and what can change after a read.
* **Recorded exchanges:** a test calls the real handler through the real route for each scenario and writes the request and response bodies to `docs/contracts/<tool>/<scenario>.json`. It fails when the output differs, and rewrites only with an explicit environment variable. The control plane copies these files and its fake answers only from them.
* **Changes:** a change to the request, the response or a rule regenerates the files, and the PR names the Control-Plane issue that takes the new files. Ship this repo first, then the control plane.

### `list_orchestrator_tools` and `call_orchestrator_tool`

Both doors serve these (see "The two fixed tools"). Over `POST`:

* **`list_orchestrator_tools`:** `POST /api/tools/list_orchestrator_tools` with `{ "args": {} }`. The answer has `isError: false` and `structuredContent: { "tools": [...] }` (`ToolListAnswer`, `src/mcp-tool-list.ts`); `content` carries the same object as JSON text. Each entry has `name`, `description`, `inputSchema` and optionally `annotations`. The two fixed tools come first, then the discovered tools the token may use, in discovery order. There is no paging. While Restate's admin API is unreachable, the answer is still `200` and holds only the two fixed tools.
* **`call_orchestrator_tool`:** `POST /api/tools/call_orchestrator_tool` with `{ "args": { "name": "<tool>", "arguments": { ... } } }`. `arguments` that is absent or not an object counts as `{}`. An `Idempotency-Key` header applies as on the direct route. The status and body are those of the direct call.
* **Refusals:** its own name answers `400 { "error": "call_orchestrator_tool cannot call itself" }`; a missing, malformed or unknown name answers `404 { "error": "unknown tool" }`. A well-formed handler name answers `503 { "error": "restate-unavailable" }` with nothing dispatched when the discovery read fails and the name is not in a cached list the door holds — no cached list exists, the held list is stale, or the forced read for a missing name fails. A name the cached list holds keeps working through a failed read; a name missing from a fresh cached list forces one new read, and the `404` refusal is given only after a successful read.

Recorded exchanges: `docs/contracts/list_orchestrator_tools/ok.json` (with a fixed two-handler catalogue) and `docs/contracts/call_orchestrator_tool/ok.json`, both from `src/__tests__/fixed-tools-contract.test.ts`.

### `set_builddown_access`

`POST /api/tools/set_builddown_access` accepts `{ "args": { "subject": "u-9", "on": false } }`. Arguments must be inside `args`: `subject` is a string of 1–255 characters (the control-plane `user.id`, also the BuildDown ID token's `sub`), and `on` is a boolean. Extra keys are refused. Only a control-plane token with `orchestrator:access` (the `access` grant) may call it; human admin/user sessions and every unrelated grant are refused. An access-only token is valid.

Off overrides stored and claim admission only for the same BuildDown subject, on each request and at sign-in. Other providers are unaffected. On removes the override and restores normal admission. Both calls are idempotent, run in the journal step `save builddown access`, and answer JSON text `{ "status": "saved" }`. Unauthorized calls return typed `isError` text `forbidden: set_builddown_access requires the access grant`; invalid arguments return a deserialization error. No paging. Recorded `off`, `on`, `forbidden`, `invalid-args` exchanges and the strict argument schema live in [contracts/set_builddown_access/](contracts/set_builddown_access/), generated by `set-builddown-access-contract.test.ts`. CON-247 consumes this contract.

### `get_fly_setup`

Call with `{ "args": {} }`; arguments belong only inside `args`. Requires an admin, or a control-plane token whose scope includes `orchestrator:secrets`. No paging. A deploy hold does not stop the route; when Restate cannot serve it answers 503 `restate-unavailable`.

The JSON text reply contains:

- `usedBy`: sorted team keys whose current execution path is Fly Machines. This excludes kg-refresh and does not prove a project can launch.
- `appSource`: `restate` after the cached backend configuration loads, otherwise `not-loaded`.
- `configured`: whether the sessions token and app are set; false before configuration loads.
- `app`: sessions app name, or `null` when absent.
- `processLevelSecrets`: `{ enabled, source }` from the current setting; `source` is `env`, `db`, or `default`.
- `reachable`: `null` when not configured (no Fly call), true when a live secrets list succeeds, false on failure. True proves permission to list app secrets; it does not prove permission to create machines.
- `reachError`: `null` without failure; otherwise `http-<status>`, `timeout` (10-second limit including the body), or `error` for network, JSON or missing-list failures. Fly failures are normal replies.
- `names`: sorted `{ name, group, projects, createdAt }` rows; empty unless reachable is true. Groups are `protection-key`, `project`, and `global`. Project rows include every current team key whose uppercase prefix matches; other groups have an empty projects list. Values and digests are never returned.

With process-level secrets enabled, a global name is passed to each implementation, planning and gap-fill machine. With that mode off, each app secret reaches each machine and the runner filters them. kg-refresh machines receive no app secrets. Secret writes remain on the admin API. Names appear in the handler's journaled output; this read writes no audit line.

### Project agent mode

The control plane uses `set_project_agent_mode` for [CON-137](https://linear.app/eudoxus/issue/CON-137/see-and-change-each-orchestrators-project-agent-modes-on-the-control).
A token with `orchestrator:projects` receives the `projects` grant and keeps the
`service` identity's `user` role. This grant authorizes the project tools —
`set_project_agent_mode`, `set_project_execution_mode`, `apply_creation_settings`,
`get_project_stage_settings`, `get_chatgpt_plan_status`, `set_project_stage`, `set_model_settings`,
`set_ab_test_share`, `add_project`, `create_issue`, `update_project_settings`, `add_model_account`, `update_model_account` and `delete_model_account` — and nothing else; it cannot start a deploy. A
deploy-only or read-only token cannot change project modes or model setup.

A token with `orchestrator:secrets` receives the `secrets` grant and keeps the
`service` identity's `user` role. This grant authorizes `get_fly_setup`, which
declares `grant: "secrets"`. It cannot authorize
deploy or project-mode changes and never grants the `admin` role.

All four recognized scopes allow read tools; a token with none is refused (401).

Request: `POST /api/tools/set_project_agent_mode` with
`{ "args": { "teamKey": "BDS", "mode": "configured" } }`.
`mode` is `configured` or `legacy`; the strict schema accepts no other keys.
Arguments must be inside `args`.
Success is HTTP 200 with MCP text containing JSON:
`{ "content": [{ "type": "text", "text": "{\"teamKey\":\"BDS\",\"agentMode\":\"configured\"}" }] }`.
Moving to legacy returns the same shape with `agentMode: "legacy"`.

A refusal is an HTTP 200 MCP envelope with `isError: true` and one text item.
The entire text is the bare code `mapping-not-found` (unknown project) or
`resolution-failed` (configured agents cannot be resolved). A caller without
admin role or projects grant receives
`forbidden: set_project_agent_mode requires the admin role`.
Recorded schema and exchanges (`set-configured`, `resolution-failed`,
`read-scope-refused`) live in [contracts/set_project_agent_mode/](contracts/set_project_agent_mode/).
`src/__tests__/set-project-agent-mode-contract.test.ts` checks them; regenerate
with `UPDATE_CONTRACT_FIXTURES=1`. CON-137 takes these files after this repo ships.
The `baseline` exchange (team key `BASE`, mode `configured`) belongs to the
[BuildDown baseline](#builddown-baseline-recordings) sequence and is recorded by
`src/__tests__/model-setup-contract.test.ts`; the recorder's regenerate hint still
names the other file.

### Creation settings

The control plane calls `apply_creation_settings` when it creates an orchestrator,
and again when an admin presses Apply. It reuses the `projects` grant (the same
`orchestrator:projects` scope that admits the project tools); no new OIDC scope is
added. A token without that grant receives the `user` role's refusal —
`forbidden: apply_creation_settings requires the admin role`.

Request: `POST /api/tools/apply_creation_settings` with
`{ "args": { "settings": { "<name>": "<value>" } } }`. Arguments must be inside
`args`, and `settings` is the only argument.

`settings` holds 1 to 32 names. Each name matches
`^[a-zA-Z][a-zA-Z0-9]{0,63}$`; each value is a string of 1 to 64
characters. A request outside those rules is refused before the handler runs:
the strict schema answers HTTP 200 with an MCP envelope whose text is the
ingress's `400 ...` deserialization error (`isError: true`).

Success is HTTP 200 with MCP text containing JSON
`{ "results": { "<name>": { "status": "...", "reason"?: "..." } } }`, with one
entry for each sent name. `status` is `applied`, `unchanged`, `skipped` or
`unsupported`; `reason` is present only when the function supplies one, and is at
most 64 characters. An unknown name or a bad value is `unsupported` for that name
only — the call never fails as a whole, and every other name still reports its
own result. The tool is idempotent: a second call with the same settings reports
`unchanged` where the first reported `applied`, so a consumer may retry it. Its
side effect runs in one journaled `ctx.run` step under the one-attempt retry policy that every tool has
(`maxAttempts: 1`), so a replay of the
invocation does not apply the settings again.

Recorded schema and exchanges (`applied`, `unchanged`, `no-credential`,
`unknown-setting`, `invalid-args`, `read-scope-refused`, `repo-prompt-files`,
`openrouter-applied`, `openrouter-unchanged`, `openrouter-no-credential`) live in
[contracts/apply_creation_settings/](contracts/apply_creation_settings/).
The three `openrouter-*` exchanges send `stageDefaults`, `repoPromptFiles` and
`openRouterAccount` together, and the scenario name states the result of
`openRouterAccount`.
`src/__tests__/apply-creation-settings-contract.test.ts` checks them; regenerate
with `UPDATE_CONTRACT_FIXTURES=1`. The control-plane consumer copies these files.

### Model setup tools

Six tools let the control plane read and change an orchestrator's model setup. Their
exchanges were recorded on 2026-12-18, and the two A/B test tools' exchanges again on
2026-12-24 for the per-stage share. Each is `POST /api/tools/<name>` with its
arguments inside `args`; nothing outside `args` is read. The four tools that declare
the `projects` grant — `get_project_stage_settings`, `set_project_stage`,
`set_model_settings` and `set_ab_test_share` — admit a control-plane token with
`orchestrator:projects` in addition to the admin role; a token with only
`orchestrator:read` is refused with `forbidden: <tool> requires the admin role`.
`get_model_settings` and `get_ab_test_share` stay readable by any valid token.
The two A/B test tools' text answers now also carry `stages`; every answer carries
`structuredContent` for a code caller.

- `get_model_settings`: args `{ backend }`, with `backend` one of `fly-machines`,
  `github-actions` and `local-docker`. `structuredContent` is `{ backend, settings }`,
  where `settings` is the map of model id to entry. `allowedKeys` stays in the second
  text item only.
- `set_model_settings`: args `{ backend, model, entry }`; `entry` is an object, `null`,
  or JSON text representing one. `structuredContent` is `{ backend, settings, results? }`,
  with `results` only when the text answer has its second item. One entry is replaced
  and every other entry is kept.
- `get_ab_test_share`: args `{ teamKey }`. `structuredContent` is
  `{ teamKey, every, stages: { planning, implementation, review } }`.
- `set_ab_test_share`: args `{ teamKey, every, stage? }`, `every` a whole number from 2 to
  10 and `stage` one of planning, implementation and review. `structuredContent` is
  `{ teamKey, every, stages: { planning, implementation, review } }`. With `stage`, only
  that stage's number changes; with no `stage`, the project number and all three stages
  are set.
- `get_project_stage_settings`: args `{ teamKey }`. `structuredContent` is
  `{ teamKey, agentMode, revision, stages?, accounts }`, the same fields as the text.
- `set_project_stage`: args `{ teamKey, stage, ... }`. `structuredContent` is the 200
  body of `putProjectAgentConfigAction`: `{ projectKey, enabled, mode, stages,
  abTestStages, revision, configRevisionId, updatedAt }`.

A refusal carries `structuredContent` `{ refused: { status, error?, code? } }`; `error`
and `code` are present only when the source supplies them. `isError` is unchanged for
each case. An unknown project is `isError: true` with text `mapping-not-found` for
`get_ab_test_share`, `set_ab_test_share` and `get_project_stage_settings`. An embedded
400 (`set_model_settings`'s invalid entry, `set_ab_test_share`'s refused value) is not
`isError`, and its text is `{ "status": 400, "body": { "error": ... } }`.
`set_project_stage`'s refusal is `isError: true` with the compact JSON of
`{ status, body: { error, code? } }`. A `set_project_stage` unknown project uses the
action's own spelling, `error: "mapping not found"` (with spaces), while the other tools
answer `mapping-not-found`; the control plane shows each as it arrives. A wrapper
`forbidden` answer has no `structuredContent`. An argument the strict schema refuses
answers `isError: true` with text `400 ...` and no `structuredContent`.

Recorded argument schemas and exchanges live in
[contracts/get_model_settings/](contracts/get_model_settings/),
[contracts/set_model_settings/](contracts/set_model_settings/),
[contracts/get_ab_test_share/](contracts/get_ab_test_share/),
[contracts/set_ab_test_share/](contracts/set_ab_test_share/),
[contracts/get_project_stage_settings/](contracts/get_project_stage_settings/) and
[contracts/set_project_stage/](contracts/set_project_stage/).
`src/__tests__/model-setup-contract.test.ts` fails when an answer differs, and
`UPDATE_CONTRACT_FIXTURES=1` rewrites them. The `set_model_settings` `ok` and
`provider-merge-<backend>` recordings use literal maps, never the built-in defaults;
the provider-merge scenarios replace `body.provider` of `test/merge-model` and keep
`test/current-model`.

### BuildDown baseline recordings

Thirteen `baseline-*` exchanges record what the control plane sends when it applies
the BuildDown baseline to a project ([AII-2601](https://linear.app/eudoxus/issue/AII-2601),
[CON-317](https://linear.app/eudoxus/issue/CON-317), consumer CON-350). They are
recorded by `src/__tests__/model-setup-contract.test.ts`, which the recorder's
regenerate hint names for every tool but `set_project_agent_mode`. The project-tool
requests use team key `BASE`; the three `get_model_settings` requests are exactly
`{ backend }` because that strict schema has no `teamKey`. Where two exchanges share a
request, the control plane selects one by scenario name: the three
`get_project_stage_settings` baseline reads all send `{ teamKey: "BASE" }`.

- One test case, one database, with stage defaults off and no defaults row: a project
  `BASE` in mode `legacy` with the two active OpenRouter accounts
  `adopted-env-openrouter-claude` and `adopted-env-openrouter-codex` records, in order,
  `get_project_stage_settings/baseline-openrouter.json`, the three
  `set_project_stage/baseline-planning.json`, `baseline-implementation.json` and
  `baseline-review.json` saves, `set_project_agent_mode/baseline.json` (mode
  `configured`), and the three `set_ab_test_share/baseline-<stage>.json` saves at
  `every: 10`. Every stage carries `abTest: true` and `invocationTimeoutMs: 5400000`;
  each save overlays one stage and keeps the earlier ones. The three stage saves answer
  revisions 1, 2 and 3 with different `configRevisionId` values; the third share answer
  shows all three stages at 10. The fixed `randomUUID` sequence gives the five config
  revisions of the sequence their own ids.
- Two single-read cases, each in a new database with no stage set, record
  `get_project_stage_settings/baseline-claude-plan.json` (the two OpenRouter accounts
  plus `adopted-env-claude-subscription`) and `baseline-both-plans.json` (those three
  plus the `customer-chatgpt-plan` `codex-subscription` profile).
- `get_model_settings/baseline-<backend>.json` for `fly-machines`, `github-actions` and
  `local-docker` records a literal map holding only `deepseek/deepseek-v4.1-flash-1017`,
  with `contextTokens: 1000000` and the OpenRouter `body.provider` limit the control
  plane sends. The control plane reads this answer before it saves the baseline stages;
  with it, it has nothing to save.

### Project tools

Five tools let the control plane add a project to an orchestrator, change its settings,
create an issue in one, read an issue's dispatch status, and list its projects. Their
exchanges were recorded on 2026-12-24, and those of `update_project_settings` on 2026-12-27.
Each is `POST /api/tools/<name>` with its arguments inside `args`; nothing outside
`args` is read. `add_project`, `update_project_settings` and `create_issue` declare the
`projects` grant, so a control-plane token with `orchestrator:projects` may call them; a token
with only `orchestrator:read` is refused with `forbidden: add_project requires the admin role`
(or `update_project_settings` or `create_issue` in place of the name). `list_projects` and `get_issue_dispatch_status` are
reads that any valid token may call. The existing text answers are unchanged; each answer also
carries `structuredContent` for a code caller.

```json
{ "args": { "teamKey": "BDS", "owner": "BuildDownAI", "repo": "skills", "defaultBranch": "main" } }
```

- `add_project`: args are the upsert body's fields — `teamKey`, `owner`, `repo`,
  `defaultBranch` and every optional project setting. On success `structuredContent` is
  `{ teamKey, owner, repo, defaultBranch, syncJobId }`, plus `warnings` when the save
  supplies them. Only these fields leave: the save body also holds `extraEnv`, and a
  runner environment value must never leave through an answer. A save's own 400 gives
  `structuredContent` `{ refused: { status, error?, code? } }` and stays a plain answer
  with no `isError`. An existing project gives `isError: true`, the text
  `project-exists: <teamKey>. Use update_project_settings to change it.`, and
  `{ refused: { status: 409, error: "project-exists" } }`.
- **`extraEnv` from a `service` caller is refused.** A `service` caller (the control
  plane) that sends `extraEnv` — including `{}` — gets `isError: true`, the text
  `extra-env-not-allowed`, and `{ refused: { status: 400, error: "extra-env-not-allowed" } }`.
  The check runs first, before the save: nothing is stored and no workflow sync starts.
  The value has already reached this orchestrator's journal, because the ingress journals
  the request; the refusal prevents its use, not its recording, so the control plane must
  never send it. A human or system caller keeps `extraEnv`, as before, and it is still
  absent from the structured answer.
- `update_project_settings`: strict args `{ teamKey, settings, dryRun? }`, with the settings
  listed in the write-tool table above. A token with `orchestrator:projects` can change
  **every** one of them on an existing project, including `autoMerge`,
  `trustedReviewAuthors`, `dependencyTokenScope` and `executionMode`, not only `reviewers`.
  A named list setting replaces the whole stored list: `reviewers` drops any reviewer, and
  any `maxTurns` in one, that the call leaves out. Success `structuredContent` is
  `{ teamKey, dryRun, changed }`, where `changed` maps each changed setting to
  `{ from, to }`, and the text is the same object as compact JSON. `syncJobId` is present
  only when the write changed `defaultBranch`, `workflowFile` or `planningWorkflowFile`
  and so started a workflow sync. A call that changes nothing succeeds with `changed: {}`.
  Each refusal gives `isError: true` and `{ refused: { status, error } }`:

  | Text | `status` | `error` |
  |---|---|---|
  | `mapping-not-found` | 404 | `mapping-not-found` |
  | `no-settings` | 400 | `no-settings` |
  | the save's message for a refused value | 400 | the same message |
  | `fly-not-eligible: <reason>` | 409 | `fly-not-eligible` |

- `create_issue`: strict args `{ teamKey, title, body }` — `teamKey` 1 to 64 characters,
  `title` 1 to 200, `body` 0 to 20000. It creates one **top-level** issue in the Linear
  project's team (the mapping key is the team key), carrying the pickup label, and adds no
  parent, project, assignee, state or priority. Success `structuredContent` is
  `{ identifier, url }`, and the text is the same object as compact JSON. Only Linear
  projects are supported: a Jira or filesystem mapping gives `isError: true`, the text
  `tracker-not-supported`, and `{ refused: { status: 400, error: "tracker-not-supported" } }`;
  an unknown `teamKey` gives `isError: true`, the text `mapping-not-found`, and
  `{ refused: { status: 404, error: "mapping-not-found" } }`. Neither of these two refusals
  makes a Linear call. The create runs in one journaled `create-issue` step under the one-attempt policy, so
  a replay of the invocation does not create a second issue.
- **A failed `create_issue` is "not confirmed".** Linear can create the issue and then fail to
  answer, so the caller cannot tell whether it exists. Repeat a 503 or a lost connection with
  the **same** `Idempotency-Key`: the route gives a repeated key the first answer. An `isError`
  answer from the create step is kept for its key, so repeating with that key cannot recover:
  look in Linear for the issue first, then use a **new** key. There is no exactly-once promise
  across a restart between Linear's write and the stored answer.
- **Label case.** The poll compares the pickup label name exactly, so `create_issue` attaches
  only a label with that exact name, the team's own before a workspace one. When the only
  usable label (team or workspace) differs in case, it gives `isError: true`, a text that
  starts `pickup-label-case-mismatch:` and names both labels and the remedy, and
  `{ refused: { status: 409, error: "pickup-label-case-mismatch" } }`. This refusal is
  certain: no label and no issue was created. Rename the label to the exact name, or change
  the pickup label on `/admin#settings`, then retry with a **new** `Idempotency-Key`, because
  the old key keeps the refusal. With no usable label in any case, the exact one is created.
- **Refused label creation.** When the pickup label must be created and Linear refuses, the
  tool gives `isError: true`, a text that starts `label-write-refused:` and carries Linear's
  message and the remedy, and `{ refused: { status: 409, error: "label-write-refused" } }`.
  No issue is created. A possible cause is that the Linear app is not a member of the team,
  though other refusals of the label creation answer the same way. Add the app to the team's
  members in Linear, then call again with a **new** `Idempotency-Key`, because the old key
  keeps the refusal.
- `list_projects`: args `{}`. `structuredContent` is `{ projects }`, the same array the
  text holds, with the same entries. It never carries `extraEnv`.
- `get_issue_dispatch_status`: args `{ identifier }`. For a non-empty `identifier`,
  `structuredContent` is `{ identifier, inFlight, recentDispatches }`, taken by name from the
  same object the text holds. Each `recentDispatches` entry is
  `{ dispatchedAt, phase, status, conclusion, prUrl, failureMessage }`, newest first, at most
  five entries. `inDedupWindow`, `dedupEntry`, `mergeVerdict`, `breakers` and
  `projectSetupChecks`, and each entry's `id` and `repo`, stay in the text only. `prUrl` is
  the URL stored on that dispatch, or `null`; `null` does not prove that no pull request
  exists, because the row can get its URL after the pull request opens, and a set `prUrl`
  does not mean success, because a failed run can have a draft pull request.
  `failureMessage` can be `null` on a failed dispatch; use `conclusion` then. `inFlight` is
  true only when one of the newest five dispatches is `dispatched` or `running`; false does
  not mean finished — it is also false before the first dispatch and between phases, so read
  `recentDispatches` too. Every field can change until the job ends; after that, a late
  review can still change `conclusion`, and a new dispatch adds an entry. An absent or empty
  `identifier` gives the unchanged text `{ "error": "identifier is required and must be a
  non-empty string" }` with no `isError`, and `structuredContent`
  `{ refused: { status: 400, error } }`, where `error` is that same message. An unknown
  identifier is not a refusal: it answers `inFlight: false` and an empty `recentDispatches`.

A wrapper `forbidden` answer, an ingress 400 (an argument of the wrong type), and a
thrown handler error carry text and `isError` only, with no `structuredContent`; the
control plane must handle a missing `structuredContent`.

Recorded argument schemas and exchanges live in [contracts/add_project/](contracts/add_project/)
(`ok`, `refused`, `project-exists`, `invalid-args`, `read-scope-refused`,
`extra-env-refused`),
[contracts/update_project_settings/](contracts/update_project_settings/) (`ok`,
`mapping-not-found`, `invalid-args`, `read-scope-refused`),
[contracts/create_issue/](contracts/create_issue/) (`ok`,
`mapping-not-found`, `tracker-not-supported`, `pickup-label-case-mismatch`,
`label-write-refused`, `invalid-args`, `read-scope-refused`) and
[contracts/list_projects/](contracts/list_projects/) (`ok`, `empty`) and
[contracts/get_issue_dispatch_status/](contracts/get_issue_dispatch_status/) (`ok`,
`in-flight`, `unknown`, `missing-identifier`).
`src/__tests__/project-tools-contract.test.ts` fails when an answer differs, and
`UPDATE_CONTRACT_FIXTURES=1` rewrites them.

### Monitor tools: health and fleet

Both tools accept `POST /api/tools/<name>` with a read-scoped service token and
return HTTP 200 with an MCP envelope: `{ "content": [{ "type": "text", "text":
"<JSON report>" }] }`. Parse `content[0].text` as JSON. Neither report is paginated.

`get_tenant_health` takes `{ "args": {} }` (no arguments). Its report contains
`runnerMode: { mode, source }`, the counts `inFlightJobCount`,
`awaitingDecisionCount`, `pendingGapfillCount`, and `projectCount`, `kgDegraded`
(embeddings degraded), `kgUnavailable` (the last sidecar probe failed, or a remote
store has not answered tool calls for five minutes), `sidecar`
(`reachable`, `toolsListed`, `lastError`, `checkedAt`), and `restate` (`sidecar`
and `registration` status). `checkedAt` is epoch milliseconds or `null` before a
probe; `lastError` is `null` with neither a probe error nor a recorded store error. `restateRetentionDays` and
`volumeSnapshotRetentionDays` are days. `kgRefreshPreflight` is `null` when no
refresh source is available, and in usable base mode it is `null` when the
orchestrator has no project (not a failed preflight); otherwise it probes the
source a refresh would use, the picked project in base mode. `setupChecks` is `null` before the first setup-check
run, otherwise the summary described in [setup-checks.md](setup-checks.md).
`stageAgents` contains `defaultsMode` (`configured` or `legacy`) and `projects`,
an array of `{ teamKey, agentMode }` with modes from the latest stored project rows.
Missing defaults or project rows mean `legacy`. Only mapped projects appear,
in ascending `teamKey` order; no mappings means `[]`, and unmapped project rows
are omitted. These additional reads use SQLite only and expose no mapping values
or runner environment values. This reports stored modes without changing any run.
See the [argument schema](contracts/get_tenant_health/args.schema.json) and
recorded [healthy](contracts/get_tenant_health/healthy.json) and
[KG degraded](contracts/get_tenant_health/degraded.json),
[stage agents](contracts/get_tenant_health/stage-agents.json), and
[setup checks](contracts/get_tenant_health/setup-checks.json) (a stored run with a `pass`, a `warn` and a `fail` row) exchanges.

`get_fleet_report` takes `{ "args": {} }` for the default 30-day look-back, or
`{ "args": { "days": 7 } }` for seven days. `days` is an optional number;
there are currently no integer or positive bounds. Unknown argument keys are
stripped by both tools' inputs. The published schemas describe their parsed
arguments. The fleet window includes dispatches at or after the cutoff and
excludes `test-org/%` repos. The response has:

* `byRepo`: per-repo `repo`, `jobs`, `issues`, `completed`, `failed`, `merged`,
  `avgPasses`, `costUsd` and `estimatedCostUsd` (USD). `merged` is the number of
  distinct merged issues of the repo, not the number of dispatch jobs (a merged issue
  is one with a `dispatched` `reconciliation_queue` row, or a parent issue whose
  roll-up is merged — recorded by its roll-up marker, in `feature` or `multi-issue`
  mode). The marker is read with a `SELECT` only: these tools never create the
  `settings` table, and a database without it finds no handled roll-up marker. The
  `reconciliation_queue` rule is unaffected, so a merged issue still counts as merged
  whether or not the table exists. Both
  cost fields come from the
  same calls as `byModel`, planning included: `costUsd` is the reported cost and
  `estimatedCostUsd` the estimate of the calls that report none.
* `byProvider`: one entry for each pair of `model` and OpenRouter `provider`, over the
  same calls as `byModel` (the model text is cut the same way). It is read from the
  `providerUse` rows stored in each call's `usage_json`. An entry has `model`, `provider`
  (`null` when OpenRouter did not name it), `calls`, `failedCalls` (the sum of row `calls`
  where the status is not 200; a row with a `null` status counts as failed),
  `recoveredCalls` (the same sum over rows with `recovered: true`), `tokensIn`,
  `tokensOut`, `costUsd` and `generationMs`. A sum is `null` when no row gave a value,
  never 0. Entries are sorted by `model`, then `calls` high to low, then `provider` with
  `null` last; an empty window gives `[]`. A call with no `providerUse`, or a malformed
  one, adds nothing. The failure rate of a provider is `failedCalls / calls` and its speed
  is `tokensOut / generationMs`. The Reports page and `list_job_accounting` do not show it.
* `byModel`: one entry per stored `stage`, `agent`, `provider`, `model` combination
  joined to jobs in the same window. Includes `calls`, `failedCalls`, `timedOutCalls`,
  `tokensIn`, `tokensOut`, `costUsd` (reported costs only), `estimatedCostUsd`
  (estimates only for calls with no reported cost), `listPriceCostUsd` (the list-price
  estimate of every call, reported or not), `listPriceMissingCalls` (calls with no price
  row or no token totals), `tierUnknownCalls` (calls that may reach a price tier without
  per-request usage), and `jobs`.
  Missing token/cost measurements and absent estimates are `null`. Implementation entries
  also have `oneShotPct` (eligible jobs), `approvedJobs` (approved jobs with pass statistics),
  `approvedPct` (approved jobs divided by all jobs with pass statistics, including unknown pass counts;
  `null` when none have statistics), `avgPasses` (known passes), `avgDurationMs`
  (jobs with both timestamps), and `stoppedJobs` (timed out or concluded
  `ended_without_callback`/`workflow_cancelled`); these six are `null` for other stages.
  A stopped implementation job with no call rows is counted in `jobs` and `stoppedJobs` of the implementation model in its stored agent snapshot (`loadStoredSnapshot`), and adds no calls, tokens or cost.
  Jobs with multiple implementation models count in each entry. Empty windows return `[]`.

* `abTest`: one entry per stored A/B project (`projectKey`) and `stage` (`planning`,
  `implementation` or `review`), with `first` and
  `second` groups. Each has stored stage `provider` and `model` from runs of issues
  that are not moved (null for empty groups, groups with only moved issues,
  invalid snapshots, or differing eligible selections), distinct `issues`,
  and `movedIssues`. Issue identity comes from the run's stored `abTests[].issueId`,
  including review-fix jobs; a run with more than one record contributes once per
  record. The stored row always comes from ModelAbTest. A stored
  reason of `no-second-row`, a stored chosen entry index differing from the row
  (0 for first, 1 for second), or a call of the stage under test on another model or
  provider than the stored selection marks its issue moved within that group.
  The calls of the kinds `plan-check`, `post-push:review-check` and `roll-up:review-check`
  are the exceptions: when the stage's list carries an `otherRow` mark such a call's
  first attempt deliberately uses a different model (the first fallback entry whose model
  differs from the stage's current model); otherwise, and on the review check's one
  account-fallback retry, it uses the stage's own account and model. Either way it does
  not move the issue, and its cost and tokens stay in the row that planned or reviewed the
  issue under that kind.
  This includes a change to the stored stage fallback model on the same account.
  A `no-second-row` run stays in group `second`. All jobs and calls of
  moved issues are excluded from comparison figures: `jobs`, `oneShotPct`,
  `approvedJobs`, `approvedPct`, `avgPasses`, `avgDurationMs`, `stoppedJobs`,
  `costUsd`, `estimatedCostUsd`, `listPriceCostUsd`, `listPriceMissingCalls`,
  `tierUnknownCalls`, `tokensIn`, `tokensOut`. Calculations match `byModel`. For planning entries, result measures come from the implementation
  jobs that used the plan of the test, under these rules. **Project and repository:**
  a job counts only when the stored run snapshot of its dispatch has the entry's
  project key and its repository matches that of the group's planning dispatch; a job
  with no known project is not counted. **Time:** a job counts only when its
  `dispatched_at` is at or after the `dispatched_at` of the issue's first planning
  dispatch that has the stored A/B record of the entry, so a job that ran before the
  test's plan is not counted. **Failed dispatch:** a `dispatch-failed` row is not counted.
  Usage and costs come only from planning calls. For implementation entries, existing
  values are unchanged. For review entries, result jobs are the issues' implementation
  and review-fix jobs carrying the review record; usage, tokens and costs come only
  from review calls. Review has no job of its own.
  Each group also has `bySize`, with exactly the keys `small`, `medium`, `large` and
  `unknown`; each part has that size's `issues`, `jobs`, `approvedJobs`, `approvedPct`,
  `oneShotPct`, `avgPasses`, `costUsd`, `listPriceCostUsd`, `listPriceMissingCalls` and
  `tierUnknownCalls`.
  The size reads the issue's own newest `pr_merge_capture` row by `merged_at`: with
  lines = additions + deletions, it is `small` when lines <= 90 and changed files <= 4,
  `large` when lines > 260 or files > 8, and `medium` otherwise. An issue with no
  capture, or with a null size input, is `unknown`. Part `issues` are the group's
  distinct unmoved issues, part `jobs` are the group's result jobs for those issues
  (a planning entry resolves a downstream job's issue through its stored record or
  PR link), and part costs come only from the stage's calls of those issues' stage
  jobs. The four parts' issues, jobs and reported costs add up to the group's own
  (issues minus `movedIssues`, jobs, and `costUsd`).
  `stageJobs` counts jobs of the stage under test and `stageAvgDurationMs` averages
  its completed jobs' durations; for a planning entry they are the planning run's
  values, while for implementation and review entries they repeat `jobs` and `avgDurationMs`.
  Each group also has `selections`, one entry per stored model among its
  unmoved runs, with the keys `provider`, `providers`, `model`, `jobs` (the number of those runs
  with that model) and `results`. A run with no stored selection adds no entry.
  Entries are distinct after the same normalization as the labels and sort by `jobs`
  high to low, then by `provider`, then by `model`, each as text. A model that ran on
  two providers is one entry: its `providers` lists each provider once in text order,
  its `provider` is the same names joined with `, `, and its figures cover both. When every unmoved
  run has a stored selection, the entries' `jobs` add up to `stageJobs`; when some
  have none, the sum is smaller. For a planning entry these are planning jobs, while
  the group's `jobs` is the implementation result count. The group's `provider` and
  `model` stay `null` when the eligible stored values differ; they are computed
  independently, so a group whose runs share a model but differ in provider keeps its
  model and has a null provider.
  `results` gives that selection its own figures over its own rows, with the keys
  `issues`, `stageJobs`, `stageAvgDurationMs`, `jobs`, `oneShotPct`, `approvedJobs`,
  `approvedPct`, `avgPasses`, `avgDurationMs`, `stoppedJobs`, `costUsd`,
  `estimatedCostUsd`, `tokensIn` and `tokensOut`, each with the meaning of the group
  key of the same name. Four rules place a row in a part. A row belongs to the
  selection stored for its run. A planning result job of an issue that was planned on
  two selections goes to the newest plan row of that issue and repository that started
  at or before the job; with no such row it goes to the earliest plan row. A row with
  no stored selection is in no part, and its figures are in the group total only.
  `results.issues` counts the distinct unmoved issues of the part, while the group's
  `issues` includes moved issues, so one issue planned on two selections counts in
  both parts and issue counts are not additive. The parts' `jobs` add up to the
  group's `jobs`, and their `stageJobs`, `costUsd`, `estimatedCostUsd`, `tokensIn` and
  `tokensOut` add up to the group's, only when every row has a stored selection; a
  missing selection leaves its work in the group total, so the sum is then smaller or,
  for an unused plan row, the same. `results.costUsd` and the token fields come from
  the stage calls of the part's stage jobs, so a planning part includes the cost of a
  `plan-check` call on the other row's model, and a review part likewise includes the cost
  of a `review-check` call. Percentages, averages and issue counts are not summed.
  Invalid snapshots
  have null labels; a stored chosen entry mismatch can still establish movement. Empty windows or windows
  without stored A/B metadata return `[]`.

Each A/B group includes cached input counts (`cacheReadTokens` and
`cacheCreationTokens`) and `byKind`, sorted by kind with `null` last.
Kinds are `plan`, `plan-study`, `plan-check`, `implement`, `post-push-fix`, `in-loop-review`,
`post-mortem`, `post-push:<reviewer id>` and `roll-up:<reviewer id>`.
A null kind means no valid string kind was stored. Each entry reports distinct
dispatch `jobs`, `calls`, `failedCalls`, `timedOutCalls`, input/cache/output
tokens, reported-only `costUsd`, every-call `listPriceCostUsd` and its
`listPriceMissingCalls` and `tierUnknownCalls` counters, `requests` (total
request-usage row count), and summed `durationMs`. Nullable measurements are
null when no call contributes a value; requests are null when no call has a
request-usage array, and an explicit empty array contributes zero. Wrong-type
metadata contributes null. A dispatch can contribute to multiple kinds, so
per-kind jobs need not sum to group jobs.
Group token, cache, reported-cost, list-price and estimate-counter totals are
summed from these sorted entries, preserving null when all entries are null.

* `oneShotPct` and `eventualPct`: first-pass approval per eligible implementation
  dispatch and eventual approval per distinct implementation issue.
* `planning`: `planned` and `unplanned` cohorts, each with `jobs`, `oneShotPct`,
  `avgPasses`, `avgCostUsd`, and `mergedPct`. `mergedPct` counts a parent issue whose
  roll-up is merged as merged, on the same rule as `byRepo.merged`.
* `escapeRate`: review escapes among measured merges — only rows captured under
  rule 2 or later (`capture_rule >= 2`) with an approval (`approval_ts` set) count;
  `null` when no measured row is in the window.
* `runaways`: ranked entries with `issueIdentifier`, `repo`, `dispatches`, and
  `consecutiveFailures`. A parent issue whose roll-up is merged is left out, on the
  same rule as `byRepo.merged`.
* `dataStartsAt`: the dispatch time of the oldest job in the look-back window, in
  epoch milliseconds, or `null` when the window has no job. `dispatch_log` keeps each
  job for 30 days and at least the newest 500 rows, so a window of 30 days or less is
  complete once the retention has run for 30 days.

The list-price fields (`listPriceCostUsd`, `listPriceMissingCalls` and
`tierUnknownCalls`), the `byKind` breakdown and the `bySize` breakdown are exposed
only through the `get_fleet_report` and `get_issue_report_card` MCP tools for the
control plane (with `byKind` and `bySize` in fleet A/B groups). The Reports page at
`/admin#reports` does not render the list-price fields: the Control Plane
orchestrator page owns that display. The Reports page's cost columns show the reported
`costUsd` plus `estimatedCostUsd` (and the planning cohort's `avgCostUsd` does not change).

`listPriceCostUsd`, `listPriceMissingCalls` and `tierUnknownCalls` cover every call of
the entry, including calls that already have a reported cost; `estimatedCostUsd` covers
only calls with no reported cost. `listPriceCostUsd` is the OpenRouter list-price
estimate of every call, `null` when no call has one, while an estimate of zero is `0`.
All three are answered at read time from the current price list; none is stored. An A/B
comparison uses the open model's `costUsd` against the frontier model's
`listPriceCostUsd`, so both sides rest on one basis. A group's `costUsd` is complete
only when its `estimatedCostUsd` is `null` and both `listPriceMissingCalls` and
`tierUnknownCalls` are 0; a reported cost can arrive up to some minutes
after the call, so a non-null `estimatedCostUsd` means some costs are still
estimates, and a positive counter means some calls can have no cost and no
estimate. The estimate of one call follows this table, where `tier` is the optional
tier on its price row:

| Price row | Call data | `costUsd` | `reason` |
| -- | -- | -- | -- |
| none for the model | any | `null` | `no-price` |
| any | `tokensIn` or `tokensOut` is `null` | `null` | `no-tokens` |
| no `tier` | token sums | base rates on the sums | `null` |
| has `tier` | `requestUsage` present | sum over requests; a request whose `inputTokens` is at least `minPromptTokens` pays the tier rates for all its tokens, each other request pays base rates | `null` |
| has `tier` | `requestUsage` is an empty list, and `tokensIn` or `tokensOut` is above 0 | as if `requestUsage` were absent (the two rows below) | as below |
| has `tier` | `requestUsage` is an empty list, and `tokensIn` and `tokensOut` are both 0 | `0` | `null` |
| has `tier` | no `requestUsage`, `tokensIn` below `minPromptTokens` | base rates on the sums | `null` |
| has `tier` | no `requestUsage`, `tokensIn` at or above `minPromptTokens` | `null` | `tier-unknown` |

The per-request calculation uses `usage_json.requestUsage`, one row of
`[inputTokens, cachedInputTokens, cacheWriteInputTokens, outputTokens]` per request where
`inputTokens` includes the cached tokens; uncached input is `inputTokens -
cachedInputTokens - cacheWriteInputTokens`, not below zero. Request rows of a wrong shape
count as absent. An empty request list counts as absent when either token sum is above 0,
so a call whose tokens no stored request accounts for is never priced as a measured zero;
an empty list on a call with both sums 0 remains a measured zero. A tier whose
`minPromptTokens` is not a safe integer of at least 1 counts as no tier. The report
tools read the optional `tier` on each row of the cached `ModelPrices` list; a Control
Plane on an older release sends no tier, so those rows use their base rates.

Despite the `Pct` suffix, rates are fractions from 0 to 1. Rates with no eligible
denominator and missing pass/cost measurements are `null`, not zero; empty
collections are `[]`. Counts and a measured zero rate can be zero.
See the [argument schema](contracts/get_fleet_report/args.schema.json),
[default window](contracts/get_fleet_report/default-days.json),
[seven-day window](contracts/get_fleet_report/seven-days.json), and
[invalid arguments](contracts/get_fleet_report/invalid-args.json) recordings.
The default-window recording includes two measured captures (one escape), yielding
`escapeRate: 0.5`. The seven-day recording contains only legacy, unapproved or
unreadable captures and yields `escapeRate: null`; these excluded rows do not
contribute to either the numerator or denominator. Control-Plane issue
[CON-261](https://linear.app/eudoxus/issue/CON-261) tracks adoption of this
computation rule and copying the fleet recordings. Control-Plane issue
[CON-262](https://linear.app/eudoxus/issue/CON-262/copy-the-get-fleet-report-contract-files-with-the-bysize-key)
copies the regenerated `get_fleet_report` recordings that carry the new `bySize`
key, including `docs/contracts/get_fleet_report/default-days.json` and
`seven-days.json`; each `bySize` part in those recordings also carries
`tierUnknownCalls`.
Control-Plane issue
[CON-280](https://linear.app/eudoxus/issue/CON-280/copy-the-get-fleet-report-contract-files-with-the-byprovider-key)
copies the same recordings once more, with the `byProvider` key.
Control-Plane issue
[CON-304](https://linear.app/eudoxus/issue/CON-304/copy-the-get-fleet-report-contract-files-with-the-byrepo)
copies the regenerated recordings that carry the `byRepo` cost fields.
Control-Plane issue
[CON-307](https://linear.app/eudoxus/issue/CON-307/copy-the-get-fleet-report-contract-files-with-the-datastartsat-key)
copies the regenerated recordings that carry the `dataStartsAt` key.
Control-Plane issue
[CON-315](https://linear.app/eudoxus/issue/CON-315/copy-the-get-fleet-report-contract-files-with-the-results-key)
copies the regenerated recordings that carry the `results` key in `selections`.
A string `days` fails ingress deserialization: the route preserves its actual
HTTP status in the recording and returns MCP `isError: true` with the ingress
400 error in the text.

### Recording a tool contract

Add a scenario to `src/__tests__/<tool>-contract.test.ts`. Initialize its database and
seed deterministic state with `testDb()`, then call the shared recorder:

```ts
const recorded = await recordExchange("my_tool", { args: { /* scenario arguments */ } });
checkExchange("my_tool", "scenario-name", recorded);
```

Import both helpers from `./contract-recorder.js`. The recorder signs a real service
token, calls the real admin route and tool handler, and validates input using the
registered handler's serde. Pass `{ scope: "orchestrator:read" }` as the third argument
to `recordExchange` to set the scope explicitly (this is also the default); use it
for a refused write scenario. The simulated Restate context supports `request` and
`run`; handlers that call durable objects need additional test setup.

`recordExchange` returns `{ request: { method, path, body }, response: { status, body } }`.
`checkExchange` compares the request body, response status, and response body with
`docs/contracts/<tool>/<scenario>.json`, mapping them to the existing
`{ request, status, response }` fixture envelope to preserve its bytes. Only the
exact environment value `1` permits creation or rewriting. For example:

```bash
UPDATE_CONTRACT_FIXTURES=1 npx vitest run src/__tests__/job-accounting-contract.test.ts
```

Review the fixture diff and coordinate changed contracts with Control-Plane as above.

## A tool that code calls

A model caller reads `content`. A code caller reads only `structuredContent`; code never parses the `content` text of a tool answer.

- The handler fills `structuredContent` from a zod schema in a shared module with no Restate import. The code caller checks the value with the same schema. A handler that builds the object itself checks it at compile time with the schema's inferred type (`satisfies` or a return type, imported with `import type`), and does not `parse` it after a write: a failed parse after a completed write would answer `isError: true` and audit `result=error` although the write is saved.
- The schema names only the fields that a caller uses.
- One bad row is skipped; it does not reject the other rows.
- The test fixture is a recorded real answer, with the date of the recording. A fixture written by a person from a field list is not sufficient.
- `POST /api/tools/<name>` passes `structuredContent` through when the handler gives one (`callTool` in `src/restate/tools-client.ts`); an answer without it keeps today's body. `/mcp` passes it through too when present (`src/mcp.ts`), so a model caller that wants the machine-readable answer can read it; an answer without it keeps the previous `content`-and-`isError` shape.

The first case is `kg_hybrid_search`: `src/kg-search-answer.ts` supplies the shared schema and sidecar adapter, used by `src/pipeline/past-lessons.ts`. Its fixture was recorded on 2026-12-04.

## Run identities

Placeholder. [AII-702](https://linear.app/eudoxus/issue/AII-702/accept-a-run-capability-at-mcp-as-a-read-only-run-identity) adds a third `IdentityKind`, `"run"`: a Restate-issued, read-only capability a dispatched run carries so it can call `/mcp` reads (e.g. `kg_*`, `get_project_binding`) without an OAuth session. This section describes that identity's shape, how it's minted and verified, and which tools it may call once that issue lands.

## Failure behaviour

| Condition | Answer |
| -- | -- |
| No or invalid token, or identity no longer allowlisted | 401 |
| `OAUTH_REDIRECT_BASE_URL` unset | 503 to every caller, on `/mcp` and on the OAuth and `.well-known` routes (`routeMcpOAuth`, `src/mcp-oauth.ts`) |
| No KG sidecar (`KG_SIDECAR_URL` unset) | Not a failure: sign-in and every non-`kg_*` tool still serve; only the `kg_*` tools are absent (row below) |
| Allowlist unreadable | 503 |
| `kg_*` call with no provider, or a capability the provider lacks | tool result `isError: true` with the pre-migration text (`no memory provider is configured` / `Tool not supported by this memory provider: <tool>`); the tool is also absent from `tools/list` |
| Any handler call — read or write, direct or through `call_orchestrator_tool` — while Restate is unreachable | 503 `restate-unavailable`; `initialize`, `get_session_identity` and `list_orchestrator_tools` still answer, since none is a Restate handler — `get_session_identity`'s `refresh` field degrades to `null` rather than erroring |
| Any handler call while a self-deploy hold is set | The call passes (AII-2448): a tool call that a restart cuts off does not stay open (Restate kills it, or runs it once more when the new version is already up and still has the handler), so the drain is not pinned. The tool that starts work checks the hold itself: `trigger_kg_refresh` answers an embedded `{ status: 409, body: { error: "deploy-in-progress" } }`, and `trigger_workflow_sync` leaves its row `pending` for the poll. Not an outage: `GET /` reports `deploy.held` and `deploy.startedAt` |
| GET or DELETE on `/mcp` | 405 with `Allow: POST` |
| Unknown JSON-RPC method / malformed tool name | JSON-RPC error `-32601` / `-32602` at HTTP 200 (a well-formed name Restate does not have instead returns the tool result `404 ...` with `isError: true`) |
| Write call below the required role | tool result `isError: true`, `forbidden: <tool> requires the <role> role`; logged |
| Write call by a `service` caller whose role would admit it but that holds no declared matching grant | tool result `isError: true`, `forbidden: <tool> is not available to a machine caller`; logged |
| `trigger_kg_refresh` with KG refresh not configured | tool result `isError: true`, "KG refresh is not configured" |
| `get_project_binding` with an unmatched `repo` or `team` | tool result `isError: true`, `No project mapping found for repo: <repo>` / `for team: <team>` |

## Checking OpenRouter costs

`check_openrouter_costs` is an operator-only admin read. The control plane does not call it. For an MCP `tools/call`, set `arguments` to `{ "dispatchId": "<dispatch-id>" }`; the MCP adapter wraps these arguments in the Restate `args` envelope. It reads only invocation rows with a nonempty `usage_json.openrouterGenerations` array; an unknown dispatch or one without IDs returns an empty list.

The JSON text response contains `dispatchId`, `invocations`, `idsNotChecked`, and `totals`. Each invocation returns `{ invocationId, model, storedCostUsd, openrouterCostUsd, differenceUsd, ids, fields, status }`, with an optional fixed `reason`. Costs are decimal strings; `differenceUsd` is OpenRouter minus stored. `fields` carries the diagnostics `{ usageUsd, byok }`: `usageUsd` is the exact decimal sum of `data.usage` across HTTP 200 replies and is null when any such reply lacks a valid value, while `byok` counts replies where `data.is_byok === true`; neither affects the comparison. `match` means exact decimal equality, `differs` means a nonzero difference, `incomplete` means a 404 or IDs skipped by the cap, and `error` means unavailable credentials, invalid costs, a timeout or other lookup failure. Unconfigured, missing and disabled accounts report `reason: "no configured account"`. An unavailable stored cost is null.

At most 200 IDs are selected across the dispatch in invocation-ID order (within an invocation, stored ID order), with four requests in flight and a 10-second timeout per call including body consumption. `ids` retains the invocation's full valid ID list; `idsNotChecked` counts valid IDs beyond the cap. There is no retry. This tool has 560-second Restate handler inactivity and ingress timeouts and an 860-second abort timeout (50 batches of four 10-second lookups plus 60 seconds of overhead, with another five minutes before abort); other tools retain their 60-second timeout. MCP clients must allow this longer wait for a worst-case batch. Missing or failed records contribute nothing to `openrouterCostUsd`, which is therefore a partial sum on incomplete/error results. `differenceUsd` is null unless all of that invocation's IDs and its stored cost are available. `totals` sums participating invocations only and includes `storedCostUsd`, `openrouterCostUsd`, `differenceUsd`, and `complete`; a missing stored cost makes the stored total null, and any incomplete/error invocation makes `complete: false` and the total difference null. An empty result has zero totals and `complete: true`.

The tool resolves each immutable account revision and performs HTTP handling inside one journaled step; only comparison results leave it. It never logs credentials or response bodies. It uses the existing ordinary account key and introduces no management-key secret. Operator check AII-2191 verified ordinary-key access live on 2026-12-03: OpenRouter accepted the ordinary account key, and every generation lookup returned HTTP 200 with `data.total_cost` present. Reference: [OpenRouter's generation reference](https://openrouter.ai/docs/api-reference/get-a-generation) declares Bearer API-key auth but its generic 403 example mentions a management key. If ordinary keys cannot read generation records, stop and obtain John's approval before introducing a management key.

The orchestrator also fills in the real OpenRouter cost on its own, through the background sweep in `startOpenRouterCostSweep` (`src/openrouter-costs.ts`), which the poll cycle starts at most once every 10 minutes and never while one runs. It visits the newest matching `model_invocation_attribution` row first: `provider` `openrouter`, `auth_mode` `openrouter-api-key`, a configured `profile_id`, a nonempty `usage_json.openrouterGenerations` array and a null `usage_json.costUsd`, all completed within the last 7 days. Each row uses up to four requests with the same 10-second timeout and has no 200-id cap. It stores the exact decimal sum only when every id has a `total_cost` above 0, except that a row completed 3 days ago or more also stores a mix that includes zeros when the sum itself is above 0. A 404, any other HTTP error, a timeout, an unreadable body, an invalid cost, a young zero, or a missing account key stores nothing for that row and leaves it for the next sweep; the 4-minute sweep limit aborts open requests and stores nothing. On a successful write it sets `usage_json.costUsd`, `costStatus` `reported` and the new `costSource` key `openrouter-generation`, and moves `changed_at` in `dispatch_log` and `review_fix_attempts`, so `list_job_accounting` serves the job again with the real charge. A row that still has no full cost after 7 days keeps `costStatus` `unavailable` and reports keep estimating it. The sweep logs one fixed line per failure or stored batch, with counts only — never a key, generation id, reply body or exception text. An empty sweep reads no credential and sends no request.

On 2026-12-02, [AII-2191](https://linear.app/eudoxus/issue/AII-2191/operator-run-the-cost-check-on-the-testing-orchestrator-for-one)'s metered `usage.cost` sum matched OpenRouter's Logs page in USD, so `usage.cost` is USD. A check about 30 hours after that run read `data.total_cost` as 0 for every generation; a re-run on 2026-12-04 gave an exact `match`, with `fields.usageUsd` also equal to the stored cost. OpenRouter can therefore report `total_cost` as 0 for some time after a call (the background sweep's "young zero" rule handles the same case). When a check on recent calls returns `differs` with `openrouterCostUsd` 0, run it again later before treating it as a real difference. Exact arithmetic preserves the decimal representation stored here; it cannot recover precision lost when upstream costs were converted to numbers. OpenRouter does not document generation retention, so 404 cannot distinguish an unknown generation from an expired record.
