# docs/

Two tiers, distinguished by what a file *is* rather than what it covers.

**Top-level `docs/*.md` are subsystem references.** Each one is the authority on its subject, and `CLAUDE.md` links to them rather than restating their contents. `CLAUDE.md` is loaded into every planning and implementation Claude invocation, but not a runner review call (see [stage-agent-configuration.md](stage-agent-configuration.md#claude-code-review-calls-skip-claudemd)), so it stays a lean index of pitfalls and conventions; depth lives here, where it is read on demand. A reference doc is expected to be accurate — it is cited as source of truth, so treat a correction here with the same care as a code change.

**Subdirectories are typed artifacts** — records of decisions and work, not maintained references. They are historical: accurate as of writing, not updated as the code moves.

## Subsystem references

| Document | Covers |
|----------|--------|
| [standing-rules.md](standing-rules.md) | The operator's rules for all design and analysis work: verify every claim in code before presenting it, do not expand the rights a deployment needs, re-evaluate ADR rules as Restate use grows |
| [pipeline-architecture.md](pipeline-architecture.md) | The step contract, the built-in steps, how `applyWiring` supplies inputs, and how a fork overrides steps or the pipeline |
| [pull-request-links.md](pull-request-links.md) | Stored issue and PR schema, publication writers and recovery, merge readers, guarded cancellation and retention |
| [github-reads.md](github-reads.md) | The five reads for a project's unreleased changes: the caller's request budget and every paged stop, conditional ETag reads, each endpoint and field mapping, the token scope, and the test replies |
| [spotter-status-tools.md](spotter-status-tools.md) | Spotter open PR and issue status tools, workflow rules, tracker mappings, local overlays, caches and failure semantics |
| [review-fix-rail.md](review-fix-rail.md) | The finding ledger, the four `review_*` tables, the webhook events that feed the fix queue, and the drain loop |
| [restate-review-fix-pilot.md](restate-review-fix-pilot.md) | Pilot setup, attempt recovery, drain and rollback procedures, automated evidence and remaining SAN checks |
| [feature-branch-grouping.md](feature-branch-grouping.md) | Parent/child issue grouping, cascade branch creation, and automatic roll-up |
| [open-model-providers.md](open-model-providers.md) | Which companies may serve an open model through OpenRouter: the rule against Chinese providers, the companies it covers, how the provider list limits a request, what leaves a request without a limit, and how to add a model |
| [workflow-envelope.md](workflow-envelope.md) | The `RunConfigV1` dispatch envelope and the legacy per-field contract |
| [runner-images.md](runner-images.md) | The image resolution ladder, publishing channels, and why a private image constrains the execution mode |
| [run-observer.md](run-observer.md) | The local run observer in `tools/run-observer/`: what it records (callbacks, OTLP telemetry, transcripts), the read API, the trajectory views, and what is not verified |
| [run-observer-architecture.md](run-observer-architecture.md) | How the run observer is built: ingest paths, the keys that join callbacks, telemetry and transcripts, how each view is derived, the one change to `src/dev-harness/index.ts`, how to add a harness, and what to check in review |
| [kg-sidecar.md](kg-sidecar.md) | The knowledge-graph sidecar, the `/mcp` proxy and its OAuth flow, and the image build |
| [mcp-server.md](mcp-server.md) | The `/mcp` door, the identity contract (kind, role, the caller object, the refresh path), which client holds which token, what ends a session, the tools service and discovery, the three entry points, every tool with its role, run identities, failure behaviour |
| [deployment.md](deployment.md) | Deploy paths, client instances, and the AWS Bedrock setup |
| [fly-secrets-migration.md](fly-secrets-migration.md) | Move an existing Fly deployment from GraphQL secret reads to Machines API secret reads: compare, remove stale names, upgrade, verify and roll back |
| [orchestrator-configuration.md](orchestrator-configuration.md) | How an orchestrator decides each setting's effective value: what boot requires and warns about, where a setting lives (environment, a seed-once settings row, an environment override, a Restate object) and which source wins, how the numeric values parse, the database path fallback, the image build stamps, and the setup checks that report each fault |
| [setup-checks.md](setup-checks.md) | The setup checks: running the command locally and on Fly, what it reads, how to read its output and exit code, where a running orchestrator shows the results and to whom, and every check, by group, each linked to the reference that explains it |
| [admin-ui.md](admin-ui.md) | The admin single-page app: how its modules become one page of separate script elements, the shared helpers, startup and routing, what each page shows and changes, how page grants reach the SPA, how its requests are routed and gated, and how to add a page |
| [access-model.md](access-model.md) | Who may sign in and what they may see: the allowlist and its env-to-database handover, the Admin/User split and per-page grants, provider binding, the per-request re-check, the audit trail, and host recovery from lockout |
| [issueless-runs.md](issueless-runs.md) | The pattern for run kinds dispatched without a tracker issue: envelope shape, jobs-store tracking row, credential flow, the workflow lifecycle (reserve, deadlines, report), operator cancel, observability, and a checklist for adding a new issueless run kind |
| [runner-context.md](runner-context.md) | Per-project settings that provision something into a run: the shared mapping-to-effect shape, which run phases apply each one, and what enabling each costs |
| [runner-callbacks.md](runner-callbacks.md) | The run tokens and callback endpoints: who mints, carries, reads, verifies, and consumes each credential; the process boundary inside the runner; the blast radius of one stray use |
| [private-npm-registry.md](private-npm-registry.md) | Private npm registry auth for the built-in `install` step: the three values, why the token rides the forwarded-secrets rail as `NPM_TOKEN`, the per-run `NPM_CONFIG_USERCONFIG` file, and where the token does and does not exist during a run |
| [restate-adoption.md](restate-adoption.md) | An assessment of what adopting Restate buys AI-Implement and what it costs: the code it deletes, the concurrency it fixes, and each downside with its path forward (the transition gate, the enforced pitfalls, determinism, the single machine, the dependency and the one-datastore path, licensing) |
| [restate.md](restate.md) | The Restate engine: the sidecar process and its ports, the SDK endpoint the orchestrator hosts, the binary-runtime test job and the default-suite exclusion, the `Operator` refresh object and the tools service, a plain-terms primer on `ctx.run` and the two retry levels, the patterns and pitfalls of working with Restate, and how a run kind's workflow is written |
| [restate-testing.md](restate-testing.md) | The two Restate test tiers walked through one file: the harness components, the variants, the fixture services, the process-side fakes, the unit-tier fakes, the rule for choosing a Restate test over a unit test, and the coverage gaps as of the AII-687 tree |
| [restate-feature-map.md](restate-feature-map.md) | The Restate feature inventory: which of kg-refresh, the review-fix pilot and the tools service use each feature, what kg-refresh uses that the pilot does not, the features nothing uses yet, the hand-rolled mechanisms that remain, and the review findings with their status |
| [review-findings-contract.md](review-findings-contract.md) | The `review-findings/v1` fenced-JSON-block contract a reviewer posts: schema, a full example, emitter obligations, and how a non-Claude reviewer emits one |
| [workflow-sync.md](workflow-sync.md) | Workflow sync: what a sync writes, removes, and seeds; the sync branch and PR; triggers and recovery; failures |
| [fly-machine-lifecycle.md](fly-machine-lifecycle.md) | How a pipeline's Fly machine is created, reused, stopped, and destroyed: the one-shot session path, the kept `kg-refresh` machine owned by the `FlyMachineProfile` object, and the scrub and idle-expiry rules |
| [execution-backends.md](execution-backends.md) | The launch path of every run kind on every backend, what a launch must carry (envelope, run tokens, runner image), the rule that the run kind sets the token set, and the launch parity test with its known-gaps list |
| [dispatch-dedup.md](dispatch-dedup.md) | The `dispatched` table: schema, who writes, reads and clears a row, and the per-tracker reconcile loop with its case table |
| [sqlite-schema.md](sqlite-schema.md) | How the orchestrator changes its SQLite schema at boot, the accounting tables and triggers, the prune rule, what a rollback leaves behind, and the rule for changing a column a trigger names |
| [ticketing-providers.md](ticketing-providers.md) | The `TicketingProvider` interface, the built-in and custom providers, per-mapping provider choice, how each provider finds work, mapping-key rules, and the limits of a mixed Linear/Jira deployment |
| [unit-tests.md](unit-tests.md) | The default test suite: where tests live, what `npm test` runs, isolation from the machine (the environment scrub and its allowlist), how test files are type-checked, fakes, fixture builders and harnesses, and the CI jobs |
| [bug-fix-tests.md](bug-fix-tests.md) | The bug-fix pattern: reproduce with a failing test before the fix, ship both in one pull request, which tier of test to write, and two worked examples |

Three references live outside this directory because they are consumed where the work happens rather than read on demand: `.env.example` is the canonical list of orchestrator environment variables, `CLAUDE.md` is the index that points at everything here, and `src/__tests__/helpers/README.md` lists the shared test helpers and where a new one goes, beside the code a test author is changing.

## Diagram conventions

Adopted 2026-08-24 (from the AII-424 / PR #327 review):

- **Flow diagrams in rendered markdown use mermaid** (```` ```mermaid ```` blocks). GitHub,
  Linear, and the Mintlify docs site all render it natively — the same source draws everywhere.
- **Validate before committing:** `npx -y @mermaid-js/mermaid-cli -i <file>.mmd -o /tmp/out.svg`.
  A mermaid syntax error renders as an error box, which is worse than ASCII art.
- **Tabular data uses markdown tables**, never a diagram — if the content is rows and columns
  wearing box art, it is a table.
- **ASCII diagrams are reserved for agent-context files** (`CLAUDE.md`), which are consumed as
  raw text every invocation. Everywhere a human sees rendered markdown, mermaid wins.

This applies to `docs/`, tracker issue bodies, and PR descriptions alike.

## Typed artifacts

| Directory | Contents |
|-----------|----------|
| `adr/` | Architecture decision records — a decision, its context, and what was rejected |
| `plans/` | Dated implementation plans and design notes for specific pieces of work |
| `solutions/` | Documented fixes to past problems, filed by category with YAML front matter (module, tags, problem_type) |
| `superpowers/` | Per-issue design specs, plans, and notes, dated and linked to their tracker issue |

## Adding a reference

Add the file at the top level, add a row above, and link it from the relevant section of `CLAUDE.md` with a one-paragraph summary plus **Full reference:**. Follow the pattern the existing entries use: `CLAUDE.md` says what the subsystem is and what its non-obvious pitfalls are; the reference says how it works.

Verify claims against the code as you write, not afterward. These documents are cited as authoritative, and an inaccurate reference is worse than a missing one — the whole point of moving depth out of `CLAUDE.md` was to make it accurate enough to trust.
