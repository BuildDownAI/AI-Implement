# Run observer

A local development aid that records what a runner does, so a run can be studied afterwards: the callbacks it sends, the harness's own telemetry, and the session transcript. It lives in `tools/run-observer/` (Python, standard library only, no install step) and is not part of the orchestrator, the runner image or the deploy.

Generated in substantial part with an AI system (Claude Code, Anthropic) and reviewed by the contributor.

## What it is for

AI-Implement already computes fleet and per-issue numbers on the orchestrator (`get_fleet_report`, `get_issue_report_card`). The observer does not repeat them. It records the layer underneath, for runs that a report card does not cover (a `dev:run`, a run against a stand-in orchestrator) and for questions a report card cannot answer: which tool calls a pass made, how long each model request took, what the reviewer saw, what external review feedback reached the implementer.

## Shape

```mermaid
flowchart LR
  R["Runner container"] -->|"callbacks to /runner and /api"| O["Run observer (127.0.0.1:8090)"]
  O -->|"forwards unchanged"| ORCH["Orchestrator, or none (sink)"]
  R -->|"OTLP/HTTP+JSON: /v1/logs, /v1/metrics, /v1/traces"| O
  R -.->|"transcripts: attach-transcripts (a copy, not a callback)"| O
  O --> D[("data directory: events, OTLP records, transcripts")]
  U["curl or a script"] -->|"GET /observer/*"| O
```

Three inputs, one read API:

| Input | How it arrives | What it gives |
|---|---|---|
| Callbacks | The runner posts to the observer instead of the orchestrator. The observer logs each request, redacts the stored copy, and forwards it unchanged when `--upstream` is set. | Per-run record: problem, plan, pipeline steps, passes, verdicts, cost, outcome |
| Harness telemetry | The model CLI exports OpenTelemetry to the observer (`POST /v1/logs`, `/v1/metrics`, `/v1/traces`, JSON only) | Per-request tokens, latency, time to first token, errors, estimated cost; per-tool duration and success; permission decisions |
| Transcripts | `attach-transcripts` copies the harness's own session record under the run | The ordered conversation: prompt, reasoning, tool calls with arguments, tool results |

The join keys are the **run key** (taken from the callback token, or `run.id` in `OTEL_RESOURCE_ATTRIBUTES` for telemetry) and the harness **session id** (a Claude Code transcript's session id equals OTel's `session.id`).

## Running it

```bash
cd tools/run-observer
python3 observer.py --data data serve --port 8090                    # record, no orchestrator behind it
python3 observer.py --data data serve --upstream https://my.orchestrator   # record and forward
python3 observer.py --data data serve --plan-file plan.md           # stand-in orchestrator: answers GET /runner/planning-context with that file

python3 observer.py --data data attach-transcripts --run <run key> --container <runner container id>
python3 observer.py --data data attach-transcripts --run <run key> path/to/transcripts   # files or folders
python3 observer.py --data data import-run .dev-runs/<timestamp>     # read a finished dev:run folder
python3 observer.py --data data report                                # per-run narrative

python3 -m unittest discover -s tests
```

To point a local `dev:run` at it, set these on the host before `npm run dev:run` (the dev harness forwards them into the container of a legacy run; see "Local dev harness" in `CLAUDE.md`):

```bash
export RUNNER_CALLBACK_URL=http://host.docker.internal:8090 RUN_PROGRESS_TOKEN=sim-r1-progress RUN_TOKEN=sim-r1-run   # fake tokens; "r1" becomes the run key
export CLAUDE_CODE_ENABLE_TELEMETRY=1 OTEL_METRICS_EXPORTER=otlp OTEL_LOGS_EXPORTER=otlp OTEL_EXPORTER_OTLP_PROTOCOL=http/json
export OTEL_EXPORTER_OTLP_ENDPOINT=http://host.docker.internal:8090 OTEL_RESOURCE_ATTRIBUTES=run.id=r1
```

`http/json` matters: the observer has no protobuf decoder and answers `415` to protobuf with that hint. Prompt and response text stay off unless you set `OTEL_LOG_USER_PROMPTS` and `OTEL_LOG_ASSISTANT_RESPONSES`.

## Read API (GET only, under `/observer/`)

| Endpoint | Returns |
|---|---|
| `/observer/health` | status, data directory, OTLP counters |
| `/observer/runs`, `/observer/runs/<id>` | run list and one run record |
| `/observer/runs/<id>/{steps,passes,plan,problem,events}` | parts of the run record |
| `/observer/runs/<id>/metrics` | per-run facts: approval and passes, planning, cost, outcome, external review, harness telemetry. No rates, no timing, no tool counts |
| `/observer/runs/<id>/external-review` | external review findings that reached the implementer, with dispositions |
| `/observer/runs/<id>/telemetry` | OTLP summary: requests, tokens, latency, errors, tool calls, sessions, per-request and per-call detail |
| `/observer/telemetry`, `/observer/telemetry/records?run=&signal=&name=&limit=` | groups by run key; raw normalized records |
| `/observer/runs/<id>/trajectory[?session=]` | runs, calls, tools and tokens per call, from the attached transcripts (see below) |
| `/observer/runs/<id>/assembled-trajectory[?session=]` | the full ordered messages |
| `/observer/events?run=&since=&limit=` | the raw callback log (request and response rows are separate, so `limit` counts both) |

`<id>` is `events-<run key>` for a run built from callbacks, or the run id recorded in an imported `dev:run` folder; the bare run key also works for the telemetry and trajectory endpoints. Anything else under `/observer/` is `404`, and any method other than GET is `405`.

## Trajectory

`trajectory` returns one **run** per harness session (one prompt, one pipeline stage) with the model **calls** inside it: the tools each call asked for, a category, input and output tokens (input includes the cached part), how the run ended (`reply` or `no_reply`), the turn cap and whether it was hit. Per-call latency, time to first token, estimated cost and per-tool duration and success come from the OTLP telemetry of the same session when it matches the transcript call for call; when it does not, `aligned` is `false`, `reason` says why, and nothing is merged. The pipeline step (`implement.1`, `review.1`) is matched by prompt kind and time overlap with the callbacks. Extra data is under `extra` in each object.

`assembled-trajectory` returns every message in order: user, assistant (reasoning, text, tool calls with arguments, usage, stop reason) and tool (the full result), each tagged with its run, session and stage (`implementation`, `review`, `planning` or `fix`).

Each harness has a parser that produces one neutral session; everything after that is harness independent:

| Harness | Source | State |
|---|---|---|
| Claude Code | session file under `~/.claude/projects/` (copied out of the container) | Parsed and checked against OTLP on a real run: per-call tokens equal, tool-use ids join |
| Codex | `codex exec --json` stdout, optionally with the prompt and a gateway request log next to it | Parsed; call grouping and token totals checked against recorded real output. The stream has no timestamps, no model name, no prompt and usage only per turn, so per-call tokens are null (and `aligned` false) unless a request log supplies them. Shell, file-change and reasoning items were not in the recordings and are tested on synthetic events only |
| OpenCode, Pi | their JSON event streams | Not built |

## What it deliberately does not do

- Fleet-level rates (one-shot and eventual approval, average passes, planned vs unplanned, merge, escape). The orchestrator has them.
- Judge or score anything. It records and exposes.
- Run in production. It binds to `127.0.0.1`, has no authentication, and stores prompts and tool output on disk. Secret-shaped values and a few key names are redacted in what it stores, which is a safety net and not a guarantee.

## Known limits

- The external review parser reads the implementer's prompt (the sections that `post-push-review` builds), so it sees only findings that reached the implementer, with no author, timestamp or thread state, and it depends on that wording. It has not been run against a real run that reached `post-push-review`.
- Only the Claude Code and Codex formats are parsed. Subagent sidechains, compaction and sessions with several prompts are not handled.
- Transcripts are not shipped out of a runner container by anything in AI-Implement. With `dev:run` they stay in the stopped container; the observer copies them with `docker cp`.
- Fly and local-Docker runs in serve mode deliver step progress and results through Restate, not `POST /runner/progress` and `/runner/result` ([runner-callbacks.md](runner-callbacks.md)), so the callback path probably cannot see them. Only legacy `dev:run` runs were tried; OTLP and transcripts do not depend on it.
- The runner environment for **configured** runs is an allowlist, which probably drops the `OTEL_*` variables. Only legacy runs were tried.
- A real orchestrator's callback tokens are signed and differ per endpoint, so the run key would be a hash; the simulated `sim-<key>-progress` tokens give readable keys.

Design, data flow and what to check in review: [run-observer-architecture.md](run-observer-architecture.md). Findings from the runs this was built on: [research/2026-12-20-run-observer-findings.md](research/2026-12-20-run-observer-findings.md).
