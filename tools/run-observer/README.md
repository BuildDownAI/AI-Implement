# run-observer

Records what a runner does so a run can be studied afterwards: its callbacks, the harness's OpenTelemetry, and its session transcript, exposed through a read-only API. A local development aid, standard library only, no install step.

Generated in substantial part with an AI system (Claude Code, Anthropic) and reviewed by the contributor.

```bash
python3 observer.py --data data serve --port 8090
python3 -m unittest discover -s tests
```

Full reference (inputs, API, how to point `npm run dev:run` at it, what is and is not verified): [docs/run-observer.md](../../docs/run-observer.md). Findings from the runs it was built on: [docs/research/2026-12-20-run-observer-findings.md](../../docs/research/2026-12-20-run-observer-findings.md).

| File | Does |
|---|---|
| `observer.py` | recording proxy for runner callbacks, run records, `import-run`, `attach-transcripts`, `report`, the read API |
| `otlp.py` | OTLP/HTTP+JSON receiver logic and telemetry summaries |
| `trajectory.py` | transcript parsers (Claude Code, Codex) and the trajectory and assembled-trajectory views |
| `tests/` | `unittest` tests on synthetic fixtures (no real transcripts) |

It binds to `127.0.0.1`, has no authentication and writes prompts and tool output to its data directory (git-ignored here as `data*/`). Do not run it where others can reach it.
