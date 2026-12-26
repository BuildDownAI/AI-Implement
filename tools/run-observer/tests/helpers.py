"""Synthetic fixtures for the run observer tests: small transcripts and OTLP payloads built in code.

Nothing here comes from a real run. The shapes follow what the harnesses write: Claude Code session files (one row per content
block, tool results in the next user row), `codex exec --json` events, and OTLP/HTTP+JSON export requests.
"""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

T0 = "2026-01-01T00:00:%02d.000Z"
FAKE = "sk-" + "abcdefghijklmnop"  # secret-shaped but fake; built at runtime so no scanner matches the source


def claude_session(sid, prompt, turns, start=0):
    """turns: [{id, tools:[{id,name,input,result,is_error?}], text?, usage:(input, output, cache_read, cache_creation)}]"""
    rows = [{"type": "queue-operation", "sessionId": sid, "timestamp": T0 % start},
            {"type": "user", "sessionId": sid, "timestamp": T0 % (start + 1), "message": {"role": "user", "content": prompt}},
            {"type": "attachment", "sessionId": sid, "timestamp": T0 % (start + 1), "attachment": {"type": "environment"}}]
    t = start + 2
    for turn in turns:
        i, o, cr, cc = turn["usage"]
        usage = {"input_tokens": i, "output_tokens": o, "cache_read_input_tokens": cr, "cache_creation_input_tokens": cc}
        msg = {"id": turn["id"], "model": "test-model", "usage": usage, "stop_reason": "tool_use" if turn.get("tools") else "end_turn"}
        blocks = [{"type": "thinking", "thinking": f"thinking in {turn['id']}"}]
        blocks += [{"type": "tool_use", "id": tl["id"], "name": tl["name"], "input": tl.get("input", {})} for tl in turn.get("tools", [])]
        if turn.get("text"): blocks.append({"type": "text", "text": turn["text"]})
        for b in blocks:  # one row per content block, same message id: how Claude Code writes it
            rows.append({"type": "assistant", "sessionId": sid, "timestamp": T0 % t, "message": {**msg, "content": [b]}})
        t += 1
        if turn.get("tools"):
            rows.append({"type": "user", "sessionId": sid, "timestamp": T0 % t, "message": {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": tl["id"], "content": tl.get("result", "ok"), "is_error": bool(tl.get("is_error"))} for tl in turn["tools"]]}})
            t += 1
    rows.append({"type": "cost-state", "sessionId": sid, "totalCostUSD": 0.1})
    return "\n".join(json.dumps(r) for r in rows) + "\n"


def codex_stream(thread, items, usage=None, fail=None):
    """items: list of (event type, item dict). Adds thread/turn events, the usual stdin notice and an optional usage or failure."""
    ev = ["Reading additional input from stdin...", json.dumps({"type": "thread.started", "thread_id": thread}), json.dumps({"type": "turn.started"})]
    ev += [json.dumps({"type": t, "item": it}) for t, it in items]
    if usage: ev.append(json.dumps({"type": "turn.completed", "usage": usage}))
    if fail: ev.append(json.dumps({"type": "turn.failed", "error": {"message": fail}}))
    return "\n".join(ev) + "\n"


def mcp_call(item_id, tool, args=None, result="done", server="repo"):
    started = {"id": item_id, "type": "mcp_tool_call", "server": server, "tool": tool, "arguments": args or {}, "result": None, "error": None, "status": "in_progress"}
    done = {**started, "result": {"content": [{"type": "text", "text": result}]}, "status": "completed"}
    return [("item.started", started), ("item.completed", done)]


def _kv(k, v):
    if isinstance(v, bool): return {"key": k, "value": {"boolValue": v}}
    if isinstance(v, int): return {"key": k, "value": {"intValue": str(v)}}
    if isinstance(v, float): return {"key": k, "value": {"doubleValue": v}}
    return {"key": k, "value": {"stringValue": str(v)}}


def otlp_logs(run_id, session_id, events):
    """events: [(name, nanos, {attrs})] as an OTLP/HTTP+JSON logs export request."""
    recs = [{"timeUnixNano": str(ns), "body": {"stringValue": name}, "attributes": [_kv("event.name", name), _kv("session.id", session_id)] + [_kv(k, v) for k, v in a.items()]} for name, ns, a in events]
    return {"resourceLogs": [{"resource": {"attributes": [_kv("run.id", run_id), _kv("service.name", "test")]}, "scopeLogs": [{"scope": {"name": "test"}, "logRecords": recs}]}]}


def otlp_metric(run_id, name, value, attrs=None, temporality=1):
    dp = {"attributes": [_kv(k, v) for k, v in (attrs or {}).items()], "timeUnixNano": "1767225600000000000", "asDouble": value}
    return {"resourceMetrics": [{"resource": {"attributes": [_kv("run.id", run_id)]}, "scopeMetrics": [{"scope": {"name": "test"}, "metrics": [
        {"name": name, "unit": "1", "sum": {"aggregationTemporality": temporality, "isMonotonic": True, "dataPoints": [dp]}}]}]}]}


def otlp_span(run_id, name, start_ns, end_ns):
    return {"resourceSpans": [{"resource": {"attributes": [_kv("run.id", run_id)]}, "scopeSpans": [{"scope": {"name": "test"}, "spans": [
        {"traceId": "ab" * 16, "spanId": "cd" * 8, "name": name, "startTimeUnixNano": str(start_ns), "endTimeUnixNano": str(end_ns), "status": {"code": 1}}]}]}]}
