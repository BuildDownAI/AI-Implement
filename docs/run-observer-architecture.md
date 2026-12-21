# Run observer: architecture and data flow

How `tools/run-observer/` is built, what it connects to, what it stores, and how each view is derived. [run-observer.md](run-observer.md) is the usage reference (commands, endpoints, limits); this page explains the design and is written so that a reviewer, human or automated, can check the code against it.

Generated in substantial part with an AI system (Claude Code, Anthropic) and reviewed by the contributor.

## 1. What changed in this PR

| Area | Files | Effect |
|---|---|---|
| Runtime code of AI-Implement | `src/dev-harness/index.ts` (+38 lines), 3 tests in `src/__tests__/dev-harness.test.ts` | `npm run dev:run` forwards a fixed list of optional host variables into the container of a **legacy** run, only when they are set, and puts `runnerCallbackUrl` in the run-config envelope of an implementation run when `RUNNER_CALLBACK_URL` is set. With none of them set the behavior is unchanged. See section 8. |
| New tool | `tools/run-observer/` (`observer.py`, `otlp.py`, `trajectory.py`, `tests/`) | A stand-alone Python 3 program, standard library only. It is not imported by, built into, or deployed with the orchestrator or the runner image. |
| Docs | `docs/run-observer.md`, this page, `docs/research/2026-12-20-run-observer-findings.md`, index rows in `docs/README.md` and `CLAUDE.md` | Reference, design, and a record of what was checked on real runs. |

Nothing under `src/` other than `src/dev-harness/index.ts` changed, and no orchestrator route, schema, table, Restate workflow or runner step was added or altered.

## 2. The problem it addresses

AI-Implement already reports fleet and per-issue numbers from the orchestrator (`get_fleet_report`, `get_issue_report_card`). What it does not keep, for a single run, is the record underneath those numbers: which tool calls each pass made, how long each model request took, what the reviewer was shown, and which external review findings reached the implementer. That record exists in three places that are never brought together:

1. the **callbacks** the runner sends to the orchestrator (`/runner/progress`, `/runner/result`, `/runner/planning-context`),
2. the **OpenTelemetry** that the model CLI can export,
3. the model CLI's own **session transcript** on the runner's disk.

The observer collects all three for one run, joins them, and serves them read-only. It exists to compare coding harnesses and to study implementer and reviewer behavior. It computes no fleet-level rate and judges nothing.

## 3. Where it sits

```mermaid
flowchart LR
  subgraph RC["Runner container (unchanged)"]
    PIPE["pipeline: implement.N, review.N, post-push-review"]
    CLI["model CLI: Claude Code or Codex"]
  end
  PIPE -->|"callbacks: POST /runner/progress, /runner/result, GET /runner/planning-context"| OBS
  CLI -->|"OTLP/HTTP+JSON: POST /v1/logs, /v1/metrics, /v1/traces"| OBS
  CLI -.->|"session transcript on the container disk"| TR["transcript files"]
  TR -.->|"attach-transcripts: docker cp or a path (manual, after the run)"| OBS
  subgraph OBS["run-observer, 127.0.0.1:8090"]
    PROXY["recording proxy (observer.py)"]
    OT["OTLP receiver (otlp.py)"]
    TJ["transcript parsers and views (trajectory.py)"]
    API["read API: GET /observer/*"]
  end
  PROXY -->|"forwards unchanged, if --upstream"| ORCH["orchestrator, or a stand-in, or none"]
  PROXY --> D[("data directory")]
  OT --> D
  TJ --> D
  D --> API
  USER["curl, a script, an agent"] -->|"GET only"| API
```

Three ingest paths and one read path. They do not share state in memory: each ingest path appends to files under the data directory, and the read API recomputes its answers from those files on every request.

**Which runs reach it.** The observer sees what the runner posts over HTTP. According to [runner-callbacks.md](runner-callbacks.md) and [restate.md](restate.md), Fly and local-Docker runs in *serve mode* deliver results and implementation step progress through the runner's Restate call instead of `POST /runner/progress` and `/runner/result`; GitHub Actions runs and runs whose launch lacks `serve: true` still post callbacks. The runs used to build and check the observer were legacy `dev:run` runs, which post callbacks. Whether serve-mode runs can be observed through the callback path was not tried and probably cannot; OTLP and transcripts do not depend on the callback path.

## 4. Identity: the keys that join the three sources

```mermaid
flowchart TB
  TOK["callback token or nonce"] -->|"sim-KEY-progress or sim-KEY-run gives KEY, otherwise sha256 prefix"| RK["run key"]
  RA["OTEL_RESOURCE_ATTRIBUTES run.id=KEY"] -->|"resource or record attribute run.id"| RK
  RK -->|"events-KEY"| RID["run id in the API"]
  SID["harness session id"] -->|"Claude Code: transcript file name equals OTel session.id"| J["session join"]
  OTR["OTLP records"] -->|"session_id attribute"| J
  TRS["transcript sessions"] -->|"session_id"| J
  TUID["tool_use id"] -->|"transcript tool_use id equals OTel tool_result tool_use_id"| J2["per-tool join"]
```

| Key | Source | Used to |
|---|---|---|
| **Run key** | Callbacks: the token or `nonce` in the request, reduced to a key (`sim-<key>-progress` or `sim-<key>-run` tokens give `<key>`; any other token gives the first 10 hex characters of its SHA-256, so the secret is not stored). OTLP: `run.id` in the resource attributes, else in the record attributes, else the session id. | Groups callbacks into one run record (`events-<key>`), selects OTLP records for `/runs/<id>/telemetry`, and names the transcript folder. |
| **Session id** | Claude Code: the transcript file name and OTel's `session.id` are the same value. Codex: the `thread_id` of the `thread.started` event. | Joins a transcript to its OTLP records. |
| **Tool-use id** | Claude Code transcript `tool_use.id` equals OTel `tool_result` `tool_use_id`. | Puts a tool's duration and success on the right call. |
| **Pipeline step id** | `implement.N`, `review.N` from callbacks. | Labels a transcript session with its step, by prompt kind and time overlap. |

Real orchestrator tokens are signed and differ per endpoint, so without the `sim-<key>-` convention the run key is a hash that cannot be chosen by the caller. The documented way to get readable keys is to give the runner fake tokens of that form when its orchestrator is the observer.

## 5. Ingest paths

### 5.1 Callbacks: the recording proxy (`observer.py`, `serve`)

Every request that is not under `/observer/` and is not `POST /v1/{logs,metrics,traces}` goes through one handler:

1. Read the body (chunked transfer is handled). Parse it as JSON if possible.
2. Derive the run key (section 4).
3. Append a **request row** to `events.jsonl`: `{seq, ts, method, path, run_key, bytes, body}`, with `body` redacted.
4. Produce the answer, in this order: if `--plan-file` is set and the request is `GET /runner/planning-context`, answer `{"planningContext": <file>}` (a stand-in for the orchestrator); else if `--upstream` is set, forward the request unchanged (same method, path, headers except `Host` and `Content-Length`, same body) and return the upstream answer, mapping a connection failure to `502`; else answer `200 {"ok":true}` (a sink).
5. Append a **response row** `{seq, response: {status, answered, bytes, planning_context?}}`. `answered` is `sink`, `forwarded` or `simulated:plan`. For `planning-context` the redacted plan text is stored, so the plan the runner received is recorded even when it came from upstream.

The observer never alters what it forwards. It stores a redacted copy: request headers are never stored (the `Authorization` header is only used to derive the run key, as a hash); secret-shaped strings (`sk-…`, JWT-shaped, GitHub token prefixes, Slack tokens) and the keys `nonce`, `token`, `progressToken`, `authorization`, `apiKey`, `api_key`, `secret` are replaced by `[redacted]`. This is a safety net and not a guarantee.

### 5.2 Run records built from callbacks (`build_event_runs`)

A run record is built on demand from `events.jsonl`; nothing is written. For each run key that has at least one `POST /runner/progress`:

- The latest report for each step id wins (a `running` report is replaced by `passed` or `failed`).
- `implement.N` and `review.N` steps become **stages**: tool counts and tool trace from the step's `outputs.telemetry.toolTrace`, tokens from `tokensIn`, `tokensOut`, `cacheReadTokens` (the callback's `tokensIn` already includes cache reads), cost from `costUsd` (Claude Code's estimate), turns from `numTurns`, the turn cap from `inputs.maxTurns`, start and end from the step.
- The `feedback-loop` step's `outputs.passes` plus the matching `review.N` outputs become **passes**: approved, score, blocking issues, feedback, cost.
- The plan comes from the recorded `planning-context` response, else from `--plan-file`.
- `/runner/result` supplies the outcome and, if present, `findingDispositions`, `internalFindings`, `externalReviewPending` and `reviewedHeadSha`.
- **External review findings** are parsed out of the text of step inputs (the "Required/Unresolved external review findings:" and "Advisory external review findings…" sections that `post-push-review` builds for the implementer) and joined to the dispositions in the result by finding key. This is prompt scraping: it sees only what reached the implementer, depends on that wording, and has not been run against a real run that reached `post-push-review` (section 11).
- The coding agent is recorded as `claude-code` with `source: "inferred: not in callbacks"`; callbacks carry no harness attribution.

A run folder produced by `npm run dev:run` can also be read with `import-run`, which builds a record from `run.log`, `plan.md`, `telemetry.json` and transcripts and stores it in `runs/<run id>.json`. `load_runs` merges both kinds; the live callback record wins on a clash of ids.

### 5.3 Harness telemetry (`otlp.py`)

`POST /v1/logs`, `/v1/metrics` and `/v1/traces` accept OTLP/HTTP with **JSON** bodies (gzip allowed). Protobuf is answered `415` with the setting that fixes it (`OTEL_EXPORTER_OTLP_PROTOCOL=http/json`), because the program has no protobuf decoder. Each export is flattened to normalized records `{seq, recv_at, signal: log|metric|span, run_key, session_id, name, ts, attrs, resource, …}` and appended to `otlp.jsonl`. Attribute values are passed through the same redaction. Unknown event or metric names are stored, never dropped. Telemetry is never forwarded.

`summarize` turns one run's records into: API requests (count, models, tokens, estimated cost, latency p50 and p95, time to first token, errors by status), tool calls (count, failures, time per tool, permission decisions) and metric totals. It was written against Claude Code's documented events (`claude_code.api_request`, `tool_result`, `tool_decision`, `api_error`, …); other OTLP-speaking harnesses land in the same file but are summarized only to the extent their names match.

### 5.4 Transcripts (`trajectory.py`)

`attach-transcripts --run <key> (--container <id> | <paths>)` copies the harness's session files under `transcripts/<run key>/`, after detecting the harness **from the content**, not the file name, and redacting secret-shaped strings. With `--container`, it runs `docker cp <container>:/home/coder/.claude/projects/-workspace` into a temporary folder and attaches from there; this, and the same copy inside `import-run`, are the only subprocesses the program starts. Nothing in AI-Implement ships transcripts out of a runner, so this step is manual.

Stored per session: `<session id>.jsonl`, and optionally `<id>.prompt.txt`, `<id>.requests.json` (a model gateway's request log, used only to fill Codex per-call tokens) and `<id>.meta.json` (a stage label taken from a folder name such as `02-review`).

## 6. From a transcript to the two views

```mermaid
flowchart LR
  F["transcripts/KEY/*.jsonl"] --> DET["detect(): claude-code or codex, from content"]
  DET --> PC["parse_claude"]
  DET --> PX["parse_codex"]
  GW["optional gateway request log"] -.-> PX
  PC --> NS["neutral session: prompt, calls, items, usage_total"]
  PX --> NS
  NS --> BA["build_assembled: every message in order"]
  NS --> BT["build_trajectory: runs, calls, tools, tokens"]
  OT["OTLP records with the same session id"] -.-> BT
  ST["run record stages: implement.N, review.N"] -.-> BT
  BA --> E1["GET /runs/ID/assembled-trajectory"]
  BT --> E2["GET /runs/ID/trajectory"]
```

The **neutral session** is the only thing the views read:

```text
{session_id, harness, prompt, first, last,
 calls:  [{model, start, end, stop_reason, usage, tools: [{id, name, result_chars, is_error}]}],
 items:  [{ts, role: user|assistant|tool, ...content, usage, stop_reason}],
 usage_total, skipped, failure}
```

- **One model call** is one assistant message. Claude Code writes one transcript row per content block with a shared message id, so rows are grouped by that id. Codex has no per-call boundary, so a new call starts when something begins after a tool call has completed; tool calls that run in parallel share a call. (Checked against recorded Codex output and a gateway request log: call counts equal request counts.)
- **`input_tokens` is the whole prompt including the cached part**; the cached and uncached parts are kept in `extra`. Claude Code: input + cache read + cache creation. A callback's `tokensIn` and the trajectory's `input_tokens` agree on that meaning; OTLP's `input_tokens` excludes cache reads.
- **A run is one harness session** (one prompt, one pipeline stage). `ended` is `reply` when the last call has no tools or only the final-answer tool (`StructuredOutput`, the reviewer's verdict), and `no_reply` otherwise, in which case `hit_cap` says whether the turn cap from the run record was reached.
- **Stage label.** `kind_of` returns `implementation`, `review`, `planning` or `fix`: an explicit label stored at attach time wins; otherwise a prompt starting with "Review" is a review and anything else an implementation. `_stage_for` then finds the `implement.N` or `review.N` step of that kind whose time window overlaps the session most. It needs timestamps, so Codex sessions get no step id.
- **Alignment with OTLP** is all-or-nothing per session. OTLP detail (latency, time to first token, estimated cost, per-tool duration and success) is merged only if the transcript has per-call usage, OTLP has the same number of API requests, and the token counts equal call for call. Otherwise `aligned` is `false`, `reason` says why, `cross_check_otlp` shows the per-session result, and nothing is merged.
- **Missing data is declared**, not filled in: `extra.fidelity_missing` lists what the harness does not record (Codex: per-call tokens, timestamps and latency, model name, prompt unless a prompt file exists; Claude Code: system prompt, tool definitions, per-attempt retries, subagent sidechains).

Field names follow a conversation-trajectory shape used by other tooling (`conversation_id`, `runs`, `calls`, `input_tokens`, `output_tokens`, `ended`, `turn_cap`, `hit_cap`, `branches`, `totals`); anything harness-specific is under `extra`.

## 7. One run, end to end

```mermaid
sequenceDiagram
  participant H as Host: npm run dev:run
  participant R as Runner container
  participant M as Model CLI in the runner
  participant O as run-observer
  participant U as Reader
  H->>R: start container, forward RUNNER_CALLBACK_URL, tokens, OTEL_* (section 8)
  R->>O: GET /runner/planning-context
  O-->>R: planningContext (plan file or upstream)
  loop up to 3 passes
    R->>M: implement.N prompt
    M->>O: OTLP logs, metrics
    R->>O: POST /runner/progress (implement.N)
    R->>M: review.N prompt
    M->>O: OTLP logs, metrics
    R->>O: POST /runner/progress (review.N, verdict)
  end
  R->>O: POST /runner/result
  Note over M,R: transcripts stay on the stopped container's disk
  U->>O: attach-transcripts --run KEY --container ID
  O->>O: docker cp, detect, redact, store
  U->>O: GET /observer/runs/events-KEY/trajectory
  O-->>U: runs, calls, tools, tokens (OTLP merged if aligned)
```

Every arrow into `O` is a write to a file under the data directory; every `GET /observer/…` reads those files and recomputes.

## 8. The one change to AI-Implement code

`src/dev-harness/index.ts` builds the container environment for `npm run dev:run`. Two edits, both inert unless the host sets the variables:

1. **Run-config envelope.** The runner reads its callback URL from the run-config envelope, not from the environment. For `phase === "implementation"` and a set `RUNNER_CALLBACK_URL`, the envelope now carries `runnerCallbackUrl`. Without it a dev run reports to the no-op reporter and only `/runner/result` could ever reach a stand-in orchestrator.
2. **Forwarded variables (legacy runs only).** When the run is not a "configured" run (`!localConfigured.snapshot`), these host variables are copied into the container if set: `ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS`, `ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU}_MODEL`, `CLAUDE_CODE_SUBAGENT_MODEL`, `CLAUDE_MODEL`, `RUNNER_CALLBACK_URL`, `RUN_PROGRESS_TOKEN`, `RUN_TOKEN`, and the model CLI's telemetry settings (`CLAUDE_CODE_ENABLE_TELEMETRY`, `CLAUDE_CODE_ENHANCED_TELEMETRY_BETA`, `OTEL_{METRICS,LOGS,TRACES}_EXPORTER`, `OTEL_EXPORTER_OTLP_{PROTOCOL,ENDPOINT}`, `OTEL_{METRIC,LOGS,TRACES}_EXPORT_INTERVAL`, `OTEL_RESOURCE_ATTRIBUTES`, `OTEL_LOG_{TOOL_DETAILS,USER_PROMPTS,ASSISTANT_RESPONSES}`). `opts.env` still overrides all of them, as before.

The runner image, the pipeline and the orchestrator are untouched. Configured runs are not changed: their environment is an allowlist, which probably drops the `OTEL_*` variables, so telemetry from a configured run was not tried. The three tests in `src/__tests__/dev-harness.test.ts` check that the variables are forwarded when set, that nothing extra appears when they are unset, and that the envelope carries `runnerCallbackUrl`.

## 9. Adding a harness

Everything after the neutral session is harness independent, so a new harness needs only a parser. In `trajectory.py`:

1. `detect(text)`: return the harness name from the content of a transcript or event stream.
2. `parse_<harness>(text, session_id, …)`: return the neutral session in section 6. Group model responses into `calls`, give every tool call an `id`, `name`, `result_chars` and `is_error`, put the ordered messages in `items`, and set `usage` per call if the harness reports it, else `usage_total` and `usage: None` on the calls (the trajectory then reports `aligned: false` and uses totals).
3. Add the harness's name to `MISSING` with what it does not record, and any tool names to `CATEGORY`.
4. Add the branch to `attach` (session id) and `load_sessions` (parse).
5. Add a synthetic fixture builder to `tests/helpers.py` and tests beside `tests/test_trajectory.py`.

OpenCode and Pi are not implemented.

## 10. Properties to check in review

| Property | Where to see it |
|---|---|
| Read API is GET only; any other method on `/observer/*` is `405`; unknown paths `404`. | `_api` in `serve`; `test_the_api_is_read_only`, `test_fleet_level_endpoints_are_gone` |
| Forwarded requests are byte-for-byte what the runner sent (body is read raw and re-sent; only `Host` and `Content-Length` are dropped). | `_handle` in `serve` |
| Stored copies are redacted; auth headers are never stored. | `redact`, `_handle`; `test_secret_shaped_values_and_keys_are_redacted`, `test_callback_bodies_are_redacted_in_the_event_log`, `test_redact_hook_is_applied_to_attributes` |
| Binds to `127.0.0.1` by default; no authentication; stores prompts and tool output on disk. | `--host` default; the data directory is git-ignored as `data*/` |
| No import of AI-Implement code, no database, no network except the optional `--upstream` and the explicit `docker cp`. | imports at the top of each file |
| Standard library only; no install step. | imports |
| Missing data is reported as missing (`null`, `aligned: false`, `fidelity_missing`), not estimated. | `build_trajectory`; `test_usage_is_per_turn_so_the_trajectory_says_unaligned`, `test_disagreeing_otlp_is_reported_and_not_used`, `test_empty_summary_does_not_invent_numbers` |
| No fleet-level metric is recomputed (approval rates, planned vs unplanned, merge, escape): per-run facts only. | `run_metrics`; `test_per_run_facts_have_no_rates_timing_or_tool_counts` |

Tests: 53 `unittest` cases (`tools/run-observer/tests/`: `test_otlp.py` 14, `test_trajectory.py` 26, `test_observer.py` 13), all on synthetic fixtures built in `tests/helpers.py`; no recorded transcript or telemetry is included. Run with `python3 -m unittest discover -s tests` from `tools/run-observer`.

## 11. What was and was not verified

Verified on real runs (see [the findings](research/2026-12-20-run-observer-findings.md)): callbacks from a legacy `dev:run` implementation reach the observer and build a run record; Claude Code OTLP arrives and joins its transcript by session id with per-call tokens equal and tool-use ids matching; the Claude Code trajectory and assembled trajectory; the Codex parser against recorded `codex exec --json` output (not a live run through this runner).

Not verified, so reviewers should treat these as untested: a run that reached `post-push-review` (the external review parser is written from the prompt formatters in `src/pipeline/steps/post-push-review.ts`, not from a real run); serve-mode Fly or local-Docker runs; configured runs; a real orchestrator as `--upstream` with its signed tokens; Codex shell, file-change and reasoning items (synthetic events only); subagent sidechains, compaction and sessions with several prompts; OpenCode and Pi.

## 12. Related documents

- [run-observer.md](run-observer.md): commands, endpoints, limits.
- [runner-callbacks.md](runner-callbacks.md): the callbacks and tokens the observer records, and which runs still use them.
- [pipeline-architecture.md](pipeline-architecture.md): the steps (`implement.N`, `review.N`, `post-push-review`) whose reports it reads.
- [review-fix-rail.md](review-fix-rail.md): the external review the findings parser reads the output of.
- [restate.md](restate.md): serve mode, which bypasses the callback path.
