"""Trajectory from harness transcripts, in a conversation-trajectory shape (runs, calls, tools, tokens). Read-only and independent of the callback and OTLP code.

Generated in substantial part with an AI system (Claude Code, Anthropic) and reviewed by the contributor (CONTRIBUTING.md, AI-generated material).

A transcript is the harness's own record of a session. `attach()` stores a redacted copy under
<data>/transcripts/<run key>/<session id>.jsonl so a run's transcripts sit with the run. Each harness has a parser that turns
its format into one neutral session (prompt, calls, tool calls, items); everything after that is harness-independent.

Parsers:
  claude  Claude Code session file (~/.claude/projects/<dir>/<session id>.jsonl). Per-call usage, timestamps. Session id equals
          OTel's session.id, which is the join with the OTLP telemetry.
  codex   `codex exec --json` stdout (JSONL events). No timestamps, no model name, no user prompt, and usage only per turn, so
          per-call tokens are null and `aligned` is false, the usual rule when usage cannot be matched to calls. A sibling
          <session>.prompt.txt (or prompt.txt next to transcript.log) supplies the prompt. Checked against recorded `codex exec --json`
          output of real runs; command, file-change and reasoning items are handled from the documented event shapes but were not in
          those recordings.

Two views:
  build_trajectory   counts and tool names per run and call (GET .../trajectory), plus extras under "extra"
  build_assembled    the full ordered messages (GET .../assembled-trajectory): prompts, reasoning, tool calls, tool results

Conventions: one run per user message (here: one harness session = one prompt = one pipeline stage), one call per model
response, `input_tokens` is the whole prompt including the cached part, `ended` is reply or no_reply. A session that finishes with a
StructuredOutput tool call (Claude's review verdict) counts as a reply. Not handled: sessions with several prompts, subagent sidechains,
compaction, OpenCode and Pi.
"""
import json
import subprocess
import tempfile
from collections import Counter
from datetime import datetime
from pathlib import Path

FINAL_TOOLS = {"StructuredOutput"}
CATEGORY = {"Read": "file", "Glob": "file", "Grep": "file", "LS": "file", "NotebookRead": "file",
            "Write": "edit", "Edit": "edit", "MultiEdit": "edit", "NotebookEdit": "edit", "file_change": "edit", "apply_patch": "edit",
            "Bash": "shell", "BashOutput": "shell", "KillShell": "shell", "command_execution": "shell",
            "WebFetch": "web", "WebSearch": "web", "web_search": "web", "Task": "subagent", "Agent": "subagent", "Skill": "skill",
            "StructuredOutput": "verdict", "TodoWrite": "other", "todo_list": "other"}
CLAUDE_MISSING = ["system prompt", "tool definitions", "per-attempt API errors and retries (only totals exist)", "subagent sidechains (not parsed)"]
CODEX_MISSING = ["per-call token usage (Codex reports it per turn)", "timestamps and latency (events carry none)", "model name",
                 "the user prompt, unless a prompt file sits next to the stream", "system prompt and tool definitions"]
MISSING = {"claude-code": CLAUDE_MISSING, "codex": CODEX_MISSING}


def category(tool):
    if tool is None: return "reply"
    return "mcp" if tool.startswith("mcp__") else CATEGORY.get(tool, "other")


# ---------------------------------------------------------------- detection and parsing
def _json_lines(text):
    for line in text.splitlines():
        line = line.strip()
        if line.startswith("{"):
            try: yield json.loads(line)
            except Exception: continue


def detect(text):
    """'claude-code', 'codex' or None, from the content (not the file name)."""
    for i, e in enumerate(_json_lines(text)):
        t = e.get("type")
        if t in ("thread.started", "turn.started", "item.started", "item.completed", "turn.completed", "turn.failed"): return "codex"
        if e.get("sessionId") or t in ("user", "assistant", "queue-operation", "attachment", "cost-state", "last-prompt"): return "claude-code"
        if i > 20: break
    return None


def _tok_claude(u):
    u = u or {}
    cr, cc, inp = u.get("cache_read_input_tokens") or 0, u.get("cache_creation_input_tokens") or 0, u.get("input_tokens") or 0
    return {"input_tokens": inp + cr + cc, "uncached_input_tokens": inp, "cached_input_tokens": cr, "cache_creation_tokens": cc, "output_tokens": u.get("output_tokens") or 0}


def parse_claude(text, session_id):
    rows = []
    for e in _json_lines(text): rows.append(e)
    ts = [r["timestamp"] for r in rows if r.get("timestamp")]
    prompt = next((r["message"]["content"] for r in rows if r.get("type") == "user" and isinstance((r.get("message") or {}).get("content"), str)), "")
    order, msgs, results, items, skipped = [], {}, {}, [], Counter()
    for r in rows:
        t, m, stamp = r.get("type"), r.get("message") or {}, r.get("timestamp")
        if t == "assistant":
            mid = m.get("id")
            if mid not in msgs:
                msgs[mid] = {"id": mid, "model": m.get("model"), "tools": [], "text": False, "usage": None, "start": stamp, "end": stamp, "stop_reason": None}
                order.append(mid)
                items.append({"ts": stamp, "role": "assistant", "message_id": mid, "model": m.get("model"), "content": [], "usage": None, "stop_reason": None})
            c, it = msgs[mid], next(x for x in reversed(items) if x.get("message_id") == mid)
            c["end"] = stamp; c["usage"] = m.get("usage") or c["usage"]; c["stop_reason"] = m.get("stop_reason") or c["stop_reason"]
            it["usage"] = m.get("usage") or it["usage"]; it["stop_reason"] = m.get("stop_reason") or it["stop_reason"]
            for b in m.get("content") or []:
                if b.get("type") == "thinking": it["content"].append({"type": "thinking", "text": b.get("thinking")})
                elif b.get("type") == "text": it["content"].append({"type": "text", "text": b.get("text")}); c["text"] = True
                elif b.get("type") == "tool_use":
                    it["content"].append({"type": "tool_use", "id": b.get("id"), "name": b.get("name"), "input": b.get("input")})
                    c["tools"].append({"id": b.get("id"), "name": b.get("name")})
        elif t == "user":
            c = m.get("content")
            if isinstance(c, str): items.append({"ts": stamp, "role": "user", "content": c})
            else:
                for b in c or []:
                    if b.get("type") == "tool_result":
                        body = b.get("content"); n = len(body) if isinstance(body, str) else len(json.dumps(body))
                        results[b.get("tool_use_id")] = {"chars": n, "is_error": bool(b.get("is_error"))}
                        items.append({"ts": stamp, "role": "tool", "tool_use_id": b.get("tool_use_id"), "is_error": bool(b.get("is_error")), "content": body})
                    elif b.get("type") == "text": items.append({"ts": stamp, "role": "user", "content": b.get("text")})
        else: skipped[t] += 1
    calls = []
    for mid in order:
        c = msgs[mid]; u = _tok_claude(c["usage"]) if c["usage"] else None
        calls.append({"model": c["model"], "start": c["start"], "end": c["end"], "stop_reason": c["stop_reason"], "usage": u,
                      "tools": [{**tl, **{"result_chars": (results.get(tl["id"]) or {}).get("chars"), "is_error": (results.get(tl["id"]) or {}).get("is_error")}} for tl in c["tools"]]})
    return {"session_id": session_id, "harness": "claude-code", "prompt": prompt, "first": min(ts) if ts else None, "last": max(ts) if ts else None,
            "calls": calls, "items": items, "usage_total": None, "skipped": skipped, "failure": None}


def _content_text(result):
    """An MCP-style result {"content":[{"type":"text","text":...}]} (or any value) as text."""
    if isinstance(result, dict) and isinstance(result.get("content"), list):
        return "\n".join(str(b.get("text", "")) for b in result["content"] if isinstance(b, dict))
    return result if isinstance(result, str) else (json.dumps(result) if result is not None else None)


def _codex_tool(item):
    """(name, input, result text, is_error) for one Codex tool-like item."""
    k = item.get("type")
    if k == "mcp_tool_call":
        err = item.get("error")
        return f"mcp__{item.get('server')}__{item.get('tool')}", item.get("arguments"), _content_text(item.get("result")) if not err else json.dumps(err), bool(err) or item.get("status") == "failed"
    if k == "command_execution":
        return "command_execution", {"command": item.get("command")}, item.get("aggregated_output"), item.get("status") == "failed" or (item.get("exit_code") not in (None, 0))
    if k == "file_change":
        return "file_change", {"changes": item.get("changes")}, None, item.get("status") == "failed"
    if k == "web_search": return "web_search", {"query": item.get("query")}, None, False
    return k, {kk: v for kk, v in item.items() if kk not in ("id", "type")}, None, item.get("status") == "failed"


def parse_codex(text, session_id=None, prompt=""):
    """`codex exec --json` stdout. A new call starts when something begins after a tool call has completed (parallel calls share a call)."""
    items, calls, cur, done, thread, usage, failure = [], [], None, 0, session_id, None, None
    tool_item = {}  # item id -> (call, tool entry)

    def new_call():
        c = {"model": None, "start": None, "end": None, "stop_reason": None, "usage": None, "tools": []}
        calls.append(c); items.append({"ts": None, "role": "assistant", "message_id": f"call-{len(calls)}", "model": None, "content": [], "usage": None, "stop_reason": None})
        return c

    def want_new(c, d): return c is None or (c["tools"] and d > 0)

    for e in _json_lines(text):
        t, it = e.get("type"), e.get("item") or {}
        if t == "thread.started": thread = e.get("thread_id") or thread
        elif t == "turn.completed" and isinstance(e.get("usage"), dict):
            u = e["usage"]; usage = usage or {"input_tokens": 0, "cached_input_tokens": 0, "cache_creation_tokens": 0, "output_tokens": 0, "reasoning_output_tokens": 0}
            usage["input_tokens"] += u.get("input_tokens") or 0; usage["cached_input_tokens"] += u.get("cached_input_tokens") or 0
            usage["cache_creation_tokens"] += u.get("cache_write_input_tokens") or 0; usage["output_tokens"] += u.get("output_tokens") or 0
            usage["reasoning_output_tokens"] += u.get("reasoning_output_tokens") or 0
        elif t == "turn.failed": failure = json.dumps(e.get("error") or e)[:300]
        elif t == "error" and not failure: failure = str(e.get("message"))[:300]
        elif t == "item.started" and it.get("type") not in ("agent_message", "reasoning", None):
            if want_new(cur, done): cur, done = new_call(), 0
            name, args, _, _ = _codex_tool(it); entry = {"id": it.get("id"), "name": name, "result_chars": None, "is_error": None}
            cur["tools"].append(entry); tool_item[it.get("id")] = (cur, entry)
            items[-1]["content"].append({"type": "tool_use", "id": it.get("id"), "name": name, "input": args})
        elif t == "item.completed":
            k = it.get("type")
            if k == "agent_message":
                if want_new(cur, done): cur, done = new_call(), 0
                items[-1]["content"].append({"type": "text", "text": it.get("text")})
            elif k == "reasoning":
                if want_new(cur, done): cur, done = new_call(), 0
                items[-1]["content"].append({"type": "thinking", "text": it.get("text")})
            elif k:
                name, args, result, err = _codex_tool(it)
                if it.get("id") not in tool_item:  # never announced: treat as started now
                    if want_new(cur, done): cur, done = new_call(), 0
                    entry = {"id": it.get("id"), "name": name, "result_chars": None, "is_error": None}
                    cur["tools"].append(entry); tool_item[it.get("id")] = (cur, entry)
                    items[-1]["content"].append({"type": "tool_use", "id": it.get("id"), "name": name, "input": args})
                _, entry = tool_item[it.get("id")]
                entry["result_chars"] = len(result) if isinstance(result, str) else None; entry["is_error"] = err
                items.append({"ts": None, "role": "tool", "tool_use_id": it.get("id"), "is_error": err, "content": result})
                done += 1
    if prompt: items.insert(0, {"ts": None, "role": "user", "content": prompt})
    return {"session_id": thread or session_id or "unknown", "harness": "codex", "prompt": prompt, "first": None, "last": None, "calls": calls, "items": items,
            "usage_total": ({"input_tokens": usage["input_tokens"], "uncached_input_tokens": usage["input_tokens"] - usage["cached_input_tokens"] - usage["cache_creation_tokens"],
                             "cached_input_tokens": usage["cached_input_tokens"], "cache_creation_tokens": usage["cache_creation_tokens"], "output_tokens": usage["output_tokens"],
                             "reasoning_output_tokens": usage["reasoning_output_tokens"]} if usage else None),
            "skipped": Counter(), "failure": failure}


def apply_gateway_usage(session, requests):
    """Per-call usage from a model gateway's request log (a request log: a JSON list whose rows of kind "usage" hold
    {input, cache_read, cache_write, output}, one per model request, input excluding the cached part). Only applied when
    the number of rows equals the number of calls, and flagged when the rows do not add up to the turn report."""
    rows = [r["usage"] for r in requests if isinstance(r, dict) and r.get("kind") == "usage" and isinstance(r.get("usage"), dict)]
    calls = session["calls"]
    if not calls or len(rows) != len(calls): return False
    for c, u in zip(calls, rows):
        inp, cr, cw, out = (u.get("input") or 0), (u.get("cache_read") or 0), (u.get("cache_write") or 0), (u.get("output") or 0)
        c["usage"] = {"input_tokens": inp + cr + cw, "uncached_input_tokens": inp, "cached_input_tokens": cr, "cache_creation_tokens": cw, "output_tokens": out}
    session["usage_source"] = "gateway request log"
    tot = session.get("usage_total")
    if tot and (sum(c["usage"]["input_tokens"] for c in calls) != tot["input_tokens"] or sum(c["usage"]["output_tokens"] for c in calls) != tot["output_tokens"]):
        session["usage_note"] = "gateway rows do not add up to the harness's own turn report"
    return True


# ---------------------------------------------------------------- storage
def dir_for(data_dir, run_key):
    return Path(data_dir) / "transcripts" / run_key


def attach(data_dir, run_key, sources, redact_text=None):
    """Copy transcript files (files, or folders searched recursively for .jsonl and transcript.log) under the run.
    Format is detected from the content. Returns [(session id, harness)]."""
    files = []
    for s in sources:
        p = Path(s)
        files += sorted([*p.rglob("*.jsonl"), *p.rglob("transcript.log")]) if p.is_dir() else [p]
    out = dir_for(data_dir, run_key); out.mkdir(parents=True, exist_ok=True); done = []
    for f in files:
        text = f.read_text(errors="replace")
        harness = detect(text)
        if harness is None: raise ValueError(f"{f}: not a recognised transcript (Claude Code session file or `codex exec --json` output)")
        if redact_text: text = redact_text(text)
        sid = f.stem if harness == "claude-code" else (parse_codex(text)["session_id"] if parse_codex(text)["session_id"] != "unknown" else f.parent.name)
        (out / f"{sid}.jsonl").write_text(text)
        prompt = f.with_name("prompt.txt")
        if harness == "codex" and prompt.exists(): (out / f"{sid}.prompt.txt").write_text(redact_text(prompt.read_text()) if redact_text else prompt.read_text())
        import re
        m = re.fullmatch(r"\d+-([a-z]+)", f.parent.name)
        if m and m.group(1) in _LABELS: (out / f"{sid}.meta.json").write_text(json.dumps({"stage": m.group(1), "from": f"folder {f.parent.name}"}))
        req = f.with_name("requests.json")
        if harness == "codex" and req.exists(): (out / f"{sid}.requests.json").write_text(redact_text(req.read_text()) if redact_text else req.read_text())
        done.append((sid, harness))
    return done


def docker_copy(container, dest):
    """Copy Claude Code's transcript folder out of a (stopped) runner container."""
    r = subprocess.run(["docker", "cp", f"{container}:/home/coder/.claude/projects/-workspace", str(dest)], capture_output=True, text=True)
    if r.returncode != 0: raise RuntimeError(f"docker cp failed: {r.stderr.strip()[:200]}")
    return dest


def attach_container(data_dir, run_key, container, redact_text=None):
    with tempfile.TemporaryDirectory() as tmp:
        docker_copy(container, tmp)
        return attach(data_dir, run_key, [tmp], redact_text)


def load_sessions(data_dir, run_key):
    d = dir_for(data_dir, run_key)
    out = []
    for f in sorted(d.glob("*.jsonl")) if d.exists() else []:
        text = f.read_text(); h = detect(text)
        if h == "claude-code": out.append(parse_claude(text, f.stem))
        elif h == "codex":
            pf = f.with_name(f.stem + ".prompt.txt")
            sess = parse_codex(text, f.stem, pf.read_text() if pf.exists() else "")
            rf = f.with_name(f.stem + ".requests.json")
            if rf.exists():
                try: apply_gateway_usage(sess, json.loads(rf.read_text()))
                except Exception: pass
            out.append(sess)
    for sess in out:
        mf = d / f"{sess['session_id']}.meta.json"
        if mf.exists():
            try: sess["stage_label"] = json.loads(mf.read_text()).get("stage")
            except Exception: pass
    return sorted(out, key=lambda s: (s["first"] is None, s["first"] or "", s["session_id"]))


# ---------------------------------------------------------------- views
_LABELS = {"implement": "implementation", "implementation": "implementation", "review": "review", "plan": "planning", "planning": "planning", "fix": "fix"}


def kind_of(session):
    """implementation, review, planning or fix. An explicit label stored at attach time (from a folder such as 02-review) wins;
    otherwise the prompt's first word: Review... is a review, anything else an implementation."""
    lab = _LABELS.get((session.get("stage_label") or "").lower())
    if lab: return lab
    first = (session["prompt"] or "").lstrip().split(" ", 1)[0].lower().strip(".:,")
    return "review" if first == "review" else "implementation"


def _stage_for(session, stages):
    """Match a session to the pipeline stage (implement.N / review.N) by prompt kind and time overlap. Needs timestamps."""
    kind = kind_of(session)
    best, best_ov = None, 0.0
    f = lambda t: datetime.fromisoformat(t.replace("Z", "+00:00")).timestamp()
    for st in stages or []:
        if st.get("stage") != kind or not st.get("started") or not st.get("ended") or not session["first"]: continue
        ov = min(f(st["ended"]), f(session["last"])) - max(f(st["started"]), f(session["first"]))
        if ov > best_ov: best, best_ov = st, ov
    return kind, best


def build_trajectory(run_id, sessions, otel=None, stages=None, only=None):
    """Trajectory for one run. `otel` = normalized OTLP records (optional), `stages` = the run record's stages."""
    otel = otel or []
    api = [r for r in otel if r["signal"] == "log" and (r["name"] or "").endswith("api_request")]
    tool_ev = {r["attrs"].get("tool_use_id"): r["attrs"] for r in otel if r["signal"] == "log" and (r["name"] or "").endswith("tool_result")}
    runs, aligned, reasons, xcheck, missing = [], True, [], {}, []
    for i, s in enumerate(sessions, 1):
        if only and not s["session_id"].startswith(only): continue  # run numbers stay those of the whole run
        calls = s["calls"]; kind, st = _stage_for(s, stages); sid = s["session_id"]
        for m in MISSING.get(s["harness"], []):
            if s.get("usage_source") == "gateway request log" and m.startswith("per-call token usage"): continue
            if m not in missing: missing.append(m)
        has_usage = bool(calls) and all(c["usage"] for c in calls)
        o = sorted((r for r in api if r.get("session_id") == sid), key=lambda r: r["attrs"].get("event.sequence") or 0)
        ok = has_usage and bool(o) and len(o) == len(calls) and all(
            (r["attrs"].get("input_tokens"), r["attrs"].get("output_tokens"), r["attrs"].get("cache_read_tokens")) ==
            (c["usage"]["uncached_input_tokens"], c["usage"]["output_tokens"], c["usage"]["cached_input_tokens"]) for c, r in zip(calls, o))
        xcheck[sid] = "no OTLP for this session" if not o else (f"matched {len(calls)}/{len(calls)} calls" if ok else f"MISMATCH: {len(calls)} transcript calls, {len(o)} OTLP requests")
        if o and has_usage and not ok: aligned = False; reasons.append(f"{sid[:8]}: transcript and OTLP disagree")
        if not has_usage: aligned = False; reasons.append(f"{sid[:8]} ({s['harness']}): usage is not reported per call; per-call tokens are null, run totals come from the turn report" if s["usage_total"] else f"{sid[:8]}: no usage reported")
        out_calls = []
        for n, c in enumerate(calls):
            u = c["usage"]
            call = {"index": n, "tool": c["tools"][0]["name"] if c["tools"] else None, "tools": [t["name"] for t in c["tools"]],
                    "category": category(c["tools"][0]["name"] if c["tools"] else None),
                    "input_tokens": u["input_tokens"] if u else None, "output_tokens": u["output_tokens"] if u else None,
                    "extra": {"cached_input_tokens": u["cached_input_tokens"] if u else None, "cache_creation_tokens": u["cache_creation_tokens"] if u else None,
                              "model": c["model"], "stop_reason": c["stop_reason"], "started": c["start"], "ended": c["end"]}}
            if ok:
                a = o[n]["attrs"]; call["extra"].update({"duration_ms": a.get("duration_ms"), "ttft_ms": a.get("ttft_ms"), "cost_usd_estimated": a.get("cost_usd"), "query_source": a.get("query_source")})
            call["extra"]["tool_calls"] = [{"id": t["id"], "name": t["name"], "result_chars": t.get("result_chars"), "is_error": t.get("is_error"),
                                            "duration_ms": (tool_ev.get(t["id"]) or {}).get("duration_ms"), "success": (tool_ev.get(t["id"]) or {}).get("success")} for t in c["tools"]]
            out_calls.append(call)
        last = out_calls[-1] if out_calls else None
        final = last is not None and (not last["tools"] or set(last["tools"]) <= FINAL_TOOLS) and not s["failure"]
        cap, ended = (st or {}).get("max_turns"), None
        ended = "reply" if final else "no_reply"
        tot = s["usage_total"]
        rin = sum(c["input_tokens"] for c in out_calls) if has_usage else (tot["input_tokens"] if tot else None)
        rout = sum(c["output_tokens"] for c in out_calls) if has_usage else (tot["output_tokens"] if tot else None)
        runs.append({"index": i, "message": " ".join((s["prompt"] or "").split())[:200], "ended": ended, "turn_cap": cap,
                     "hit_cap": bool(ended == "no_reply" and cap and len(out_calls) >= cap),
                     "context_at_start": out_calls[0]["input_tokens"] if out_calls else None,
                     "input_tokens": rin, "output_tokens": rout, "total_tokens": (rin + rout) if rin is not None and rout is not None else None,
                     "branch_input_tokens": 0, "branch_output_tokens": 0, "calls": out_calls, "branches": [],
                     "extra": {"session_id": sid, "harness": s["harness"], "stage": (st or {}).get("stage"), "pass": (st or {}).get("pass"), "kind": kind,
                               "step_id": f"{'implement' if kind == 'implementation' else 'review'}.{(st or {}).get('pass')}" if st else None,
                               "stage_label": s.get("stage_label"),
                               "started": s["first"], "ended_at": s["last"], "failure": s["failure"], "usage_source": s.get("usage_source", "harness transcript" if s["harness"] == "claude-code" else "turn report"),
                               **({"usage_note": s["usage_note"]} if s.get("usage_note") else {}),
                               "final_tool": last["tools"][0] if last and last["tools"] and final else None,
                               "cached_input_tokens": (sum(c["extra"]["cached_input_tokens"] for c in out_calls) if has_usage else (tot["cached_input_tokens"] if tot else None)),
                               **({"reasoning_output_tokens": tot["reasoning_output_tokens"]} if tot and "reasoning_output_tokens" in tot else {})}})
    known = all(r["input_tokens"] is not None for r in runs) and bool(runs)
    return {"conversation_id": run_id, "aligned": aligned, "reason": "; ".join(reasons) or None,
            "totals": {"runs": len(runs), "main_calls": sum(len(r["calls"]) for r in runs), "branch_calls": 0,
                       "input_tokens": sum(r["input_tokens"] for r in runs) if known else None, "output_tokens": sum(r["output_tokens"] for r in runs) if known else None,
                       "total_tokens": sum(r["total_tokens"] for r in runs) if known else None, "branch_input_tokens": 0, "branch_output_tokens": 0},
            "runs": runs,
            "extra": {"harnesses": sorted({r["extra"]["harness"] for r in runs}), "cross_check_otlp": xcheck, "fidelity_missing": missing,
                      "input_tokens_note": "whole prompt including cached tokens, as gateway token counts usually are"}}


def build_assembled(run_id, sessions, redact=None, only=None):
    """Assembled trajectory: every message in order, with full tool arguments and tool results."""
    items, skipped, missing = [], Counter(), []
    for i, s in enumerate(sessions, 1):
        if only and not s["session_id"].startswith(only): continue
        skipped.update(s["skipped"])
        for m in MISSING.get(s["harness"], []):
            if m not in missing: missing.append(m)
        for it in s["items"]:
            items.append({"run": i, "session_id": s["session_id"], "stage": kind_of(s), "ts": it.get("ts"), "harness": s["harness"], **{k: v for k, v in it.items() if k != "ts"}})
    out = {"conversation_id": run_id, "items": items, "subagents": {},
           "fidelity": {"missing": missing, "restored_browser_outputs": 0, "rows_not_conversation": dict(skipped),
                        "note": "rows_not_conversation: harness bookkeeping (attachments, queue operations, cost-state); not shown"}}
    return redact(out) if redact else out
