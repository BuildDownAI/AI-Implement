"""OTLP/HTTP+JSON receiver logic for the run observer: harness-level telemetry.

Generated in substantial part with an AI system (Claude Code, Anthropic) and reviewed by the contributor (CONTRIBUTING.md, AI-generated material).

Pure functions (no I/O except `append`), standard library only. The observer's HTTP server calls
`ingest()` for POST /v1/logs, /v1/metrics and /v1/traces, and `summarize()` for the read API.

Normalized record (one JSON line in <data>/otlp.jsonl):
  {seq, recv_at, signal: log|metric|span, run_key, session_id, name, ts, attrs, resource, ...signal fields}

Correlation: the runner sets OTEL_RESOURCE_ATTRIBUTES="run.id=<id>,..."; run_key is that value, else the
harness session id. The observer's callback run `events-<key>` and this run_key are the same <key>.

Written against Claude Code's documented events and metrics (claude_code.api_request, tool_result, ...).
Other harnesses that speak OTLP land here too; unknown names are stored and counted, never dropped.
"""
import gzip
import json
import time
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

SIGNAL_PATHS = {"/v1/logs": "log", "/v1/metrics": "metric", "/v1/traces": "span"}


# ---------------------------------------------------------------- decoding
def _any(v):
    """OTLP AnyValue -> python."""
    if not isinstance(v, dict): return v
    if "stringValue" in v: return v["stringValue"]
    if "intValue" in v:
        try: return int(v["intValue"])
        except (TypeError, ValueError): return v["intValue"]
    if "doubleValue" in v: return v["doubleValue"]
    if "boolValue" in v: return v["boolValue"]
    if "arrayValue" in v: return [_any(x) for x in v["arrayValue"].get("values", [])]
    if "kvlistValue" in v: return {kv.get("key"): _any(kv.get("value")) for kv in v["kvlistValue"].get("values", [])}
    if "bytesValue" in v: return "<bytes>"
    return None


def _attrs(lst):
    return {kv.get("key"): _any(kv.get("value")) for kv in (lst or []) if isinstance(kv, dict)}


def _iso(nanos):
    try: return datetime.fromtimestamp(int(nanos) / 1e9, tz=timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    except (TypeError, ValueError): return None


def _num(x):
    if isinstance(x, bool): return None
    if isinstance(x, (int, float)): return x
    try: return float(x)
    except (TypeError, ValueError): return None


def _truthy(x):
    return x is True or (isinstance(x, str) and x.strip().lower() == "true")


def _clean(d, redact):
    return redact(d) if redact else d


def _key(resource, attrs):
    return str(resource.get("run.id") or attrs.get("run.id") or attrs.get("session.id") or resource.get("session.id") or "") or None


def normalize(signal, payload, redact=None):
    """One OTLP JSON export request -> list of normalized records. Tolerant: skips what it cannot read."""
    out = []
    root = {"log": "resourceLogs", "metric": "resourceMetrics", "span": "resourceSpans"}[signal]
    scope_key = {"log": "scopeLogs", "metric": "scopeMetrics", "span": "scopeSpans"}[signal]
    for rs in (payload or {}).get(root, []) or []:
        resource = _attrs((rs.get("resource") or {}).get("attributes"))
        for sc in rs.get(scope_key) or rs.get("instrumentationLibrary" + scope_key[5:], []) or []:
            scope = (sc.get("scope") or {}).get("name")
            if signal == "log":
                for lr in sc.get("logRecords", []):
                    a = _attrs(lr.get("attributes")); body = _any(lr.get("body"))
                    name = a.get("event.name") or (body if isinstance(body, str) else None) or "log"
                    out.append({"signal": "log", "name": name, "ts": _iso(lr.get("timeUnixNano") or lr.get("observedTimeUnixNano")),
                                "attrs": _clean(a, redact), "resource": _clean(resource, redact), "scope": scope,
                                "severity": lr.get("severityText"), "trace_id": lr.get("traceId") or None, "span_id": lr.get("spanId") or None,
                                "body": _clean(body, redact) if not isinstance(body, str) or body != name else None,
                                "run_key": _key(resource, a), "session_id": a.get("session.id") or resource.get("session.id")})
            elif signal == "metric":
                for m in sc.get("metrics", []):
                    kind = next((k for k in ("sum", "gauge", "histogram", "exponentialHistogram", "summary") if k in m), None)
                    if not kind: continue
                    body = m[kind]
                    for dp in body.get("dataPoints", []):
                        a = _attrs(dp.get("attributes"))
                        val = dp.get("asInt", dp.get("asDouble"))
                        rec = {"signal": "metric", "name": m.get("name"), "unit": m.get("unit"), "kind": kind, "ts": _iso(dp.get("timeUnixNano")),
                               "value": _num(val) if val is not None else None, "attrs": _clean(a, redact), "resource": _clean(resource, redact),
                               "scope": scope, "temporality": {1: "delta", 2: "cumulative"}.get(body.get("aggregationTemporality")),
                               "run_key": _key(resource, a), "session_id": a.get("session.id") or resource.get("session.id")}
                        if kind == "histogram": rec["count"], rec["sum"] = _num(dp.get("count")), _num(dp.get("sum"))
                        out.append(rec)
            else:
                for sp in sc.get("spans", []):
                    a = _attrs(sp.get("attributes"))
                    s, e = sp.get("startTimeUnixNano"), sp.get("endTimeUnixNano")
                    dur = round((int(e) - int(s)) / 1e6, 1) if s and e else None
                    out.append({"signal": "span", "name": sp.get("name"), "ts": _iso(s), "end": _iso(e), "duration_ms": dur,
                                "trace_id": sp.get("traceId"), "span_id": sp.get("spanId"), "parent_span_id": sp.get("parentSpanId") or None,
                                "status": (sp.get("status") or {}).get("code"), "attrs": _clean(a, redact), "resource": _clean(resource, redact),
                                "scope": scope, "run_key": _key(resource, a), "session_id": a.get("session.id") or resource.get("session.id")})
    return out


def decode_body(raw, content_type="", content_encoding=""):
    """HTTP body -> (payload, error). Only JSON is supported (the observer has no protobuf decoder)."""
    if (content_encoding or "").lower() == "gzip":
        try: raw = gzip.decompress(raw)
        except Exception as e: return None, f"bad gzip: {e}"
    ct = (content_type or "").lower()
    if "protobuf" in ct or "x-protobuf" in ct:
        return None, "OTLP protobuf is not supported; set OTEL_EXPORTER_OTLP_PROTOCOL=http/json"
    try: return (json.loads(raw) if raw else {}), None
    except Exception as e: return None, f"body is not JSON: {e}"


def append(data_dir, records, state):
    """Append normalized records to <data>/otlp.jsonl; `state` = {'seq': int} is advanced in place."""
    p = Path(data_dir) / "otlp.jsonl"
    with p.open("a") as f:
        for r in records:
            state["seq"] += 1
            r = {"seq": state["seq"], "recv_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), **r}
            f.write(json.dumps(r) + "\n")


def load(data_dir):
    p = Path(data_dir) / "otlp.jsonl"
    out = []
    if p.exists():
        for line in p.read_text().splitlines():
            try: out.append(json.loads(line))
            except Exception: continue
    return out


def last_seq(data_dir):
    recs = load(data_dir)
    return recs[-1]["seq"] if recs else 0


def for_run(records, run_key):
    """Records of one run. run_key may be the callback key ('r2'), the run id ('events-r2') or a harness session id."""
    k = (run_key or "").removeprefix("events-")
    return [r for r in records if r.get("run_key") == k or r.get("session_id") == k]


def groups(records):
    g = defaultdict(lambda: {"records": 0, "signals": Counter(), "sessions": set(), "first": None, "last": None})
    for r in records:
        x = g[r.get("run_key") or "unknown"]; x["records"] += 1; x["signals"][r["signal"]] += 1
        if r.get("session_id"): x["sessions"].add(r["session_id"])
        t = r.get("ts")
        if t: x["first"] = min(x["first"], t) if x["first"] else t; x["last"] = max(x["last"], t) if x["last"] else t
    return [{"run_key": k, "records": v["records"], "signals": dict(v["signals"]), "sessions": len(v["sessions"]), "first": v["first"], "last": v["last"]}
            for k, v in sorted(g.items())]


# ---------------------------------------------------------------- summary
def _short(name):
    return (name or "").removeprefix("claude_code.")


def _pctl(xs, p):
    xs = sorted(x for x in xs if x is not None)
    return xs[min(len(xs) - 1, int(p * len(xs)))] if xs else None


def summarize(records, detail=True):
    """Harness-level facts for one run's records. Anything absent stays absent (null/0), never guessed."""
    logs = [r for r in records if r["signal"] == "log"]
    metrics = [r for r in records if r["signal"] == "metric"]
    spans = [r for r in records if r["signal"] == "span"]
    by = lambda n: sorted((r for r in logs if _short(r["name"]) == n), key=lambda r: (r.get("ts") or "", r["attrs"].get("event.sequence") or 0))
    api, tools, errs = by("api_request"), by("tool_result"), by("api_error")
    tokens = lambda r, k: _num(r["attrs"].get(k)) or 0
    sessions = {}
    for r in records:
        sid = r.get("session_id")
        if not sid: continue
        s = sessions.setdefault(sid, {"session_id": sid, "first": None, "last": None, "api_requests": 0, "cost_usd": 0.0, "tool_calls": 0, "models": set()})
        t = r.get("ts")
        if t: s["first"] = min(s["first"], t) if s["first"] else t; s["last"] = max(s["last"], t) if s["last"] else t
    for r in api:
        s = sessions.get(r.get("session_id"))
        if s: s["api_requests"] += 1; s["cost_usd"] += _num(r["attrs"].get("cost_usd")) or 0; s["models"].add(r["attrs"].get("model"))
    for r in tools:
        s = sessions.get(r.get("session_id"))
        if s: s["tool_calls"] += 1
    by_tool = defaultdict(lambda: {"calls": 0, "failures": 0, "duration_ms": 0.0})
    for r in tools:
        a = r["attrs"]; t = by_tool[a.get("tool_name") or "?"]
        t["calls"] += 1; t["failures"] += 0 if _truthy(a.get("success")) else 1; t["duration_ms"] += _num(a.get("duration_ms")) or 0
    mt = defaultdict(lambda: {"value": 0.0, "points": 0, "temporality": None})
    for r in metrics:
        if r.get("value") is None: continue
        typ = (r["attrs"] or {}).get("type")
        k = _short(r["name"]) + (f"[{typ}]" if typ and _short(r["name"]) in ("token.usage", "lines_of_code.count", "active_time.total") else "")
        m = mt[k]; m["points"] += 1; m["temporality"] = r.get("temporality")
        # delta points add up; cumulative points are running totals per series, so keep the largest
        m["value"] = max(m["value"], r["value"]) if r.get("temporality") == "cumulative" else m["value"] + r["value"]
    ts = [r["ts"] for r in records if r.get("ts")]
    out = {
        "records": len(records), "signals": dict(Counter(r["signal"] for r in records)), "first": min(ts) if ts else None, "last": max(ts) if ts else None,
        "events_by_name": dict(Counter(_short(r["name"]) for r in logs)),
        "sessions": [{**s, "models": sorted(m for m in s["models"] if m), "cost_usd": round(s["cost_usd"], 6)} for s in sessions.values()],
        "api": {"requests": len(api), "models": dict(Counter(r["attrs"].get("model") for r in api)),
                "tokens": {"input": int(sum(tokens(r, "input_tokens") for r in api)), "output": int(sum(tokens(r, "output_tokens") for r in api)),
                           "cache_read": int(sum(tokens(r, "cache_read_tokens") for r in api)), "cache_creation": int(sum(tokens(r, "cache_creation_tokens") for r in api))},
                "cost_usd_estimated": round(sum(_num(r["attrs"].get("cost_usd")) or 0 for r in api), 6) if api else None,
                "duration_ms": {"total": round(sum(_num(r["attrs"].get("duration_ms")) or 0 for r in api)), "p50": _pctl([_num(r["attrs"].get("duration_ms")) for r in api], .5),
                                "p95": _pctl([_num(r["attrs"].get("duration_ms")) for r in api], .95)},
                "ttft_ms_p50": _pctl([_num(r["attrs"].get("ttft_ms")) for r in api], .5),
                "errors": len(errs), "errors_by_status": dict(Counter(str(r["attrs"].get("status_code")) for r in errs)),
                "retries_exhausted": len(by("api_retries_exhausted")), "by_query_source": dict(Counter(r["attrs"].get("query_source") for r in api))},
        "tools": {"calls": len(tools), "failures": sum(v["failures"] for v in by_tool.values()),
                  "by_tool": {k: {**v, "duration_ms": round(v["duration_ms"])} for k, v in sorted(by_tool.items(), key=lambda kv: -kv[1]["calls"])},
                  "decisions": dict(Counter(f'{r["attrs"].get("tool_name")}:{r["attrs"].get("decision")}' for r in by("tool_decision")))},
        "other_events": {n: len(by(n)) for n in ("user_prompt", "compaction", "subagent_completed", "api_refusal") if by(n)},
        "metrics": {k: {"value": round(v["value"], 6), "points": v["points"], "temporality": v["temporality"]} for k, v in sorted(mt.items())},
        "spans": {"count": len(spans), "by_name": dict(Counter(r["name"] for r in spans))} if spans else None,
        "note": "cost_usd is Claude Code's own estimate at Claude prices; not the provider's bill",
    }
    if detail:
        out["api_requests"] = [{"ts": r.get("ts"), "session_id": r.get("session_id"), "model": r["attrs"].get("model"), "query_source": r["attrs"].get("query_source"),
                                "input_tokens": _num(r["attrs"].get("input_tokens")), "output_tokens": _num(r["attrs"].get("output_tokens")),
                                "cache_read_tokens": _num(r["attrs"].get("cache_read_tokens")), "cost_usd": _num(r["attrs"].get("cost_usd")),
                                "duration_ms": _num(r["attrs"].get("duration_ms")), "ttft_ms": _num(r["attrs"].get("ttft_ms")),
                                "status": r["attrs"].get("request_status"), "request_id": r["attrs"].get("request_id")} for r in api][:500]
        out["tool_calls"] = [{"ts": r.get("ts"), "session_id": r.get("session_id"), "tool": r["attrs"].get("tool_name"), "success": _truthy(r["attrs"].get("success")),
                              "duration_ms": _num(r["attrs"].get("duration_ms")), "error": r["attrs"].get("error") or r["attrs"].get("error_type"),
                              "input": r["attrs"].get("tool_input") or r["attrs"].get("tool_parameters")} for r in tools][:1000]
    return out
