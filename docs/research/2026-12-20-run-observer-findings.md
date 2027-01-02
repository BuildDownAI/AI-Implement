# Run observer: findings

Accurate as of 2026-12-20; a record, not a maintained reference. The reference is [run-observer.md](../run-observer.md). Generated in substantial part with an AI system (Claude Code, Anthropic) and reviewed by the contributor.

## The test run

One implementation run of `examples/local-demo` through `npm run dev:run --phase implementation`, with a stand-in orchestrator (the observer answering `GET /runner/planning-context` from a file) and a non-Anthropic model behind an Anthropic-compatible endpoint. Claude Code's OpenTelemetry export was on (`http/json`, tool details on, prompts and responses off). The run was approved on the first pass in 393 s.

## What each source gives

| | Callbacks | OTLP telemetry | Transcript |
|---|---|---|---|
| Per-call tokens | totals per step | yes | yes |
| Per-call latency, time to first token | no | yes | no (message timestamps only) |
| Per-call cost | per step | yes (the harness's estimate) | session total only |
| Tool name, arguments, result text | a capped list of summaries (200) | name, duration, success; arguments with `OTEL_LOG_TOOL_DETAILS` | all of it, in order |
| Which model turn asked for which tool | no | no (events are written at completion, `api_request` has no link to its tools) | yes (same message) |
| Reasoning text, prompt text | prompt in the step inputs | off by default | yes |
| Pipeline step and run identity | yes | via `run.id` | no (only a session id and the working directory) |
| Permission decisions, hooks, plugin loads | no | yes | no |
| System prompt, tool definitions, per-attempt API errors | no | only with raw API bodies enabled | no |

Telemetry and transcript complement each other: the transcript is the record of what happened, the telemetry says how long and how much.

## Verified

- Claude Code exports telemetry in non-interactive (`-p`) mode. The run produced 131 records (56 logs, 75 metrics) from two sessions: implement (11 model requests) and review (3).
- A Claude Code transcript's session id equals OTel's `session.id`, and its tool-use ids equal OTel's `tool_use_id` (11 of 11). Per-call input, output and cache-read tokens in the transcript equal OTel's for all 14 calls.
- The callbacks' `tokensIn` includes cache reads: OTel input 54,132 plus cache read 379,072 equals the callbacks' 433,204. Cost agreed to the cent (0.5633 both ways). Tool calls agreed (14, 11 in implement and 3 in review).
- About 60% of the run was tool execution, not the model: 14 model requests took 124 s in total (median 5.9 s, 95th percentile 35 s) and the 8 Bash calls took 181 s, out of about 306 s of active time (installs and builds).
- Claude Code's cost figure is its own estimate at Claude prices, so for a non-Anthropic model it is not the provider's bill.
- A Claude session's last call can be `StructuredOutput` (the review verdict); a rule that calls any run ending on a tool call "no reply" mislabels it.
- Sizes for this run: OTLP records 137 KB; transcripts 471 KB; the callback log about 2.6 MB per run, because step reports repeat the prompt and diff in their inputs (`running`, then `passed`). Raw API bodies were not collected; an estimate is about 1.7 MB for this run (every request resends the whole context, so it grows roughly with requests times context size), and Claude Code truncates each content field at 60 KB by default.

## Codex

Checked against recorded `codex exec --json` output of real runs (not included here): events are `thread.started` (the thread id), `item.started` and `item.completed` for `agent_message` and `mcp_tool_call` (server, tool, arguments, result, error, status), and `turn.completed` with usage for the whole turn. There are no timestamps, no model name and no user prompt. `input_tokens` includes the cached part, and `output_tokens` includes reasoning.

A rule that starts a new call when something begins after a tool call completed, and lets parallel tool calls share a call, found 21 and 11 calls in two stages whose gateway had logged exactly 21 and 11 model requests. With that gateway's per-request usage rows the per-call tokens sum to the turn report exactly.

Not seen in any recording: `command_execution`, `file_change`, `reasoning`, `web_search` items and `turn.failed`. They follow the documented event shapes and have synthetic tests only. Codex needs the Responses API, so a live run needs an endpoint that serves it.

## What the review loop looks like from outside

- The in-runner implementer and reviewer are separate model calls by the pipeline, in one container. The reviewer returns a structured verdict to the pipeline; it never talks to the implementer. The pipeline puts the feedback into the next implement prompt.
- The review step receives the issue, the acceptance bar and the diff, and has read-only tools. The external reviewer is a bot on GitHub that sees the PR.
- A fix pass, in the original run or in a later review-fix run, receives the external findings in its prompt. That is what the external review parser reads.

## Open

- Real `post-push-review` and review-fix runs have not been observed, so the external review parser and the multi-pass paths are untested on real data.
- Getting transcripts out of real runner containers, passing `OTEL_*` to configured runs, and setting a meaningful `run.id` are not done.
- OpenCode and Pi parsers; a read-only GitHub reader for the external reviewer's comments (author, time, thread state, check per head commit); grouping the runs of one pull request into one cycle.
- No ground truth for "this implementation was correct" or "this verdict was right" exists for real tickets. Usable signals are CI results, external findings after an internal approval, human review, and merge or revert; each is noisy.
- A trace backend (an LLM observability tool) was considered and deferred: a UI is not needed yet, and OTLP as the interface keeps it possible later.
