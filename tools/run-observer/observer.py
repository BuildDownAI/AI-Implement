#!/usr/bin/env python3
"""run-observer: records what is observable about AI-Implement runs: callbacks, harness telemetry (OTLP) and trajectories.

Generated in substantial part with an AI system (Claude Code, Anthropic) and reviewed by the contributor (CONTRIBUTING.md, AI-generated material).
A local development aid, not part of the orchestrator or the runner: it binds to 127.0.0.1 by default and has no authentication.

Inputs (stdlib only):
  serve         recording proxy for runner -> orchestrator callbacks (logs, then forwards unchanged), and
                a read-only results API under /observer/ (runs, steps, passes, plan, problem, events, per-run facts, external review, telemetry, trajectory)
  import-run    reads a finished `dev:run` folder (.dev-runs/<ts>/) into a run record
  import-events writes run records built from the callback log (the API builds them live, so this is optional)
  attach-transcripts stores a run's harness transcripts; /trajectory and /assembled-trajectory read them (trajectory.py)
  OTLP/HTTP+JSON harness telemetry arrives at POST /v1/{logs,metrics,traces} (otlp.py)
Output on the command line:
  report        per-run narrative (problem, plan, steps, passes)
Fleet-level rates (one-shot, eventual, planned vs unplanned, merge, escape) are not computed here: the orchestrator's get_fleet_report has them.

Everything unobservable is reported as null/"not observed", never guessed.
"""
import argparse, hashlib, http.server, json, re, subprocess, sys, threading, time, urllib.parse, urllib.request, urllib.error
from collections import Counter
from pathlib import Path

import trajectory  # transcript import and trajectory views (same directory)
import otlp  # harness telemetry: OTLP/HTTP+JSON receiver and summaries (same directory)

SECRET_RE = re.compile(r"(sk-[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{8,}|xox[bp]-[A-Za-z0-9-]+)")
DROP_HEADERS = {"authorization", "cookie", "x-api-key"}
SECRET_KEYS = {"nonce", "token", "progresstoken", "authorization", "apikey", "api_key", "secret"}



def redact(v):
    if isinstance(v, str):
        return SECRET_RE.sub("[redacted]", v)
    if isinstance(v, list):
        return [redact(x) for x in v]
    if isinstance(v, dict):
        return {k: ("[redacted]" if k.lower() in SECRET_KEYS else redact(x)) for k, x in v.items()}
    return v


# ---------------------------------------------------------------- serve (recording proxy)
def serve(args):
    data = Path(args.data); data.mkdir(parents=True, exist_ok=True)
    log = data / "events.jsonl"; lock = threading.Lock(); seq = [0]
    otlp_seq = {"seq": otlp.last_seq(data)}; otlp_stats = {"accepted": 0, "rejected": 0, "last_error": None}

    class H(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a): pass

        def _json(self, code, obj):
            out = json.dumps(obj).encode()
            self.send_response(code); self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(out))); self.end_headers(); self.wfile.write(out)

        def _read_body(self):
            """Request body; handles chunked transfer encoding, which Node exporters may use."""
            if "chunked" in (self.headers.get("transfer-encoding") or "").lower():
                chunks = []
                while True:
                    size = int(self.rfile.readline().split(b";")[0].strip() or b"0", 16)
                    if size == 0:
                        self.rfile.readline(); break
                    chunks.append(self.rfile.read(size)); self.rfile.readline()
                return b"".join(chunks)
            n = int(self.headers.get("content-length") or 0)
            return self.rfile.read(n) if n else b""

        def _otlp(self):
            """OTLP/HTTP+JSON from harnesses (logs, metrics, traces): stored in otlp.jsonl, never forwarded."""
            sig = otlp.SIGNAL_PATHS[self.path.split("?")[0]]
            payload, err = otlp.decode_body(self._read_body(), self.headers.get("content-type"), self.headers.get("content-encoding"))
            if err:
                with lock: otlp_stats["rejected"] += 1; otlp_stats["last_error"] = err
                return self._json(415 if "protobuf" in err else 400, {"error": err})
            recs = otlp.normalize(sig, payload, redact)
            with lock:
                otlp.append(data, recs, otlp_seq); otlp_stats["accepted"] += len(recs)
            return self._json(200, {"partialSuccess": {}})

        def _api(self):
            """Read-only results API under the reserved /observer/ prefix: never logged, never forwarded."""
            u = urllib.parse.urlparse(self.path); q = urllib.parse.parse_qs(u.query)
            parts = [x for x in u.path.split("/") if x][1:]
            if self.command != "GET": return self._json(405, {"error": "read-only"})
            try:
                if parts == ["health"]:
                    return self._json(200, {"ok": True, "data_dir": str(data), "runs": len(load_runs(data, args.plan_file)),
                                            "otlp": {**otlp_stats, "records_stored": otlp_seq["seq"]}})
                if parts == ["runs"]:
                    return self._json(200, {"runs": [run_summary(r) for r in load_runs(data, args.plan_file)]})
                if len(parts) == 3 and parts[0] == "runs" and parts[2] == "telemetry":
                    recs = otlp.for_run(otlp.load(data), parts[1])
                    return self._json(200, {"run_id": parts[1], "found": bool(recs), **(otlp.summarize(recs) if recs else {"note": "no OTLP telemetry for this run key"})})
                if parts == ["telemetry"]:
                    return self._json(200, {"groups": otlp.groups(otlp.load(data)), "receiver": otlp_stats})
                if parts == ["telemetry", "records"]:
                    recs = otlp.load(data)
                    if q.get("run"): recs = otlp.for_run(recs, q["run"][0])
                    if q.get("signal"): recs = [r for r in recs if r["signal"] == q["signal"][0]]
                    if q.get("name"): recs = [r for r in recs if q["name"][0] in (r.get("name") or "")]
                    return self._json(200, {"records": recs[: int((q.get("limit") or [200])[0])], "total": len(recs)})
                if len(parts) == 3 and parts[0] == "runs" and parts[2] in ("trajectory", "assembled-trajectory"):
                    key = parts[1].removeprefix("events-")
                    sess = trajectory.load_sessions(data, key)
                    if not sess:
                        return self._json(404, {"error": "no transcripts attached to this run", "run_id": parts[1],
                                                "how": f"python3 observer.py --data {data} attach-transcripts --run {key} --container <runner container id>  (or pass transcript files or folders)"})
                    only = (q.get("session") or [None])[0]
                    if only and not any(x["session_id"].startswith(only) for x in sess):
                        return self._json(404, {"error": "no such session in this run", "sessions": [x["session_id"] for x in sess]})
                    if parts[2] == "assembled-trajectory":
                        return self._json(200, trajectory.build_assembled(parts[1], sess, redact, only))
                    rec = next((x for x in load_runs(data, args.plan_file) if x["run_id"] in (parts[1], "events-" + key)), None)
                    tele = [r for r in otlp.load(data) if r.get("session_id") in {x["session_id"] for x in sess}]
                    return self._json(200, trajectory.build_trajectory(parts[1], sess, tele, (rec or {}).get("stages"), only))
                if len(parts) >= 2 and parts[0] == "runs":
                    r = next((x for x in load_runs(data, args.plan_file) if x["run_id"] == parts[1]), None)
                    if r is None: return self._json(404, {"error": "unknown run", "run_id": parts[1]})
                    if len(parts) == 2: return self._json(200, r)
                    if parts[2:] == ["metrics"]: return self._json(200, run_metrics(r, otlp.for_run(otlp.load(data), r["run_id"])))
                    if parts[2:] == ["external-review"]:
                        return self._json(200, r.get("external_review") or {"findings": [], "note": "no external review data in this run record"})
                    if parts[2:] == ["events"]:
                        return self._json(200, {"events": read_events(data, parts[1].removeprefix("events-"))})
                    if parts[2:] in (["steps"], ["passes"], ["plan"], ["problem"]):
                        key = {"steps": "stages", "passes": "passes", "plan": "plan", "problem": "problem"}[parts[2]]
                        return self._json(200, {key: r.get(key)})
                if parts == ["events"]:
                    return self._json(200, {"events": read_events(data, (q.get("run") or [None])[0], int((q.get("since") or [0])[0]), int((q.get("limit") or [500])[0]))})
            except Exception as e:
                return self._json(500, {"error": str(e)})
            return self._json(404, {"error": "unknown endpoint", "endpoints": ["/observer/health", "/observer/runs", "/observer/runs/<id>",
                                    "/observer/runs/<id>/{steps,passes,plan,problem,events,metrics,external-review,telemetry}", "/observer/runs/<id>/trajectory", "/observer/runs/<id>/assembled-trajectory[?session=]", "/observer/telemetry", "/observer/telemetry/records?run=&signal=&name=&limit=", "POST /v1/{logs,metrics,traces} (OTLP/HTTP+JSON)", "/observer/events?run=&since=&limit="]})

        def _handle(self):
            if self.path.startswith("/observer/") or self.path == "/observer": return self._api()
            if self.command == "POST" and self.path.split("?")[0] in otlp.SIGNAL_PATHS: return self._otlp()
            n = int(self.headers.get("content-length") or 0)
            raw = self.rfile.read(n) if n else b""
            try: body = json.loads(raw) if raw else None
            except Exception: body = {"_unparsed_bytes": len(raw)}
            # run key: hash of the credential/nonce, so events of one run group without storing the secret
            ident = (self.headers.get("authorization") or (body.get("nonce") if isinstance(body, dict) else "") or "")
            # simulated runs carry tokens like "sim-<id>-progress" / "sim-<id>-run": group them by <id>.
            # Real tokens are signed per phase and differ per endpoint, so they would need their claims decoded.
            ms = re.search(r"sim-([A-Za-z0-9]+)-(?:progress|run)", ident)
            run_key = ms.group(1) if ms else (hashlib.sha256(ident.encode()).hexdigest()[:10] if ident else None)
            with lock:
                seq[0] += 1
                ev = {"seq": seq[0], "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "method": self.command,
                      "path": self.path, "run_key": run_key, "bytes": len(raw), "body": redact(body)}
                with log.open("a") as f: f.write(json.dumps(ev) + "\n")
            status, out, answered = 200, b'{"ok":true}', "sink"
            if args.plan_file and self.command == "GET" and self.path.startswith("/runner/planning-context"):
                # simulated orchestrator: hand the runner the plan, as the real endpoint does from the ticket comments
                out = json.dumps({"planningContext": Path(args.plan_file).read_text()}).encode(); answered = "simulated:plan"
            elif args.upstream:
                answered = "forwarded"
                req = urllib.request.Request(args.upstream.rstrip("/") + self.path, data=raw or None, method=self.command,
                                             headers={k: v for k, v in self.headers.items() if k.lower() not in ("host", "content-length")})
                try:
                    with urllib.request.urlopen(req, timeout=60) as r: status, out = r.status, r.read()
                except urllib.error.HTTPError as e: status, out = e.code, e.read()
                except Exception as e: status, out = 502, json.dumps({"error": str(e)}).encode()
            with lock:
                rb = {"status": status, "answered": answered, "bytes": len(out)}
                if self.path.startswith("/runner/planning-context"):  # the plan the runner was handed
                    try: rb["planning_context"] = redact(json.loads(out).get("planningContext"))
                    except Exception: pass
                with log.open("a") as f: f.write(json.dumps({"seq": ev["seq"], "response": rb}) + "\n")
            self.send_response(status); self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(out))); self.end_headers(); self.wfile.write(out)

        do_GET = do_POST = do_PUT = do_DELETE = _handle

    srv = http.server.ThreadingHTTPServer((args.host, args.port), H)
    print(f"run-observer listening on {args.host}:{args.port} -> {args.upstream or '(sink only)'}; events: {log}", flush=True)
    srv.serve_forever()


# ---------------------------------------------------------------- import-run (dev:run folder)
def _read_jsonl(p):
    for line in Path(p).read_text().splitlines():
        try: yield json.loads(line)
        except Exception: continue


def _text(content):
    if isinstance(content, str): return content
    return "\n".join(b.get("text", "") for b in content if isinstance(b, dict) and b.get("type") == "text")


def _step_summary(name, inp):
    inp = inp or {}
    key = {"Bash": "command", "Read": "file_path", "Write": "file_path", "Edit": "file_path",
           "Grep": "pattern", "Glob": "pattern"}.get(name)
    return (str(inp.get(key, ""))[:110]) if key else ""


def parse_transcript(path):
    first_user, ts, steps, models, usage_by_id, verdict, last_text = None, [], [], set(), {}, None, ""
    for o in _read_jsonl(path):
        if o.get("timestamp"): ts.append(o["timestamp"])
        m = o.get("message") or {}
        if o.get("type") == "user" and first_user is None:
            first_user = _text(m.get("content", ""))
        if o.get("type") == "assistant":
            if m.get("model"): models.add(m["model"])
            if m.get("usage") and m.get("id"): usage_by_id[m["id"]] = m["usage"]
            for b in (m.get("content") or []):
                if not isinstance(b, dict): continue
                if b.get("type") == "tool_use":
                    steps.append({"tool": b["name"], "detail": _step_summary(b["name"], b.get("input"))})
                    if b["name"] == "StructuredOutput": verdict = b.get("input")
                elif b.get("type") == "text": last_text = b.get("text", "")
    if verdict is None:
        mt = re.search(r"\{.*\}", last_text, re.S)
        if mt:
            try: verdict = json.loads(mt.group(0))
            except Exception: pass
    tok = lambda k: sum((u.get(k) or 0) for u in usage_by_id.values())
    fu = first_user or ""
    stage = "review" if "Review the implementation against" in fu else "planning" if "planning files" in fu else "implementation"
    return {"stage": stage, "file": Path(path).name, "first_prompt": fu, "models": sorted(models),
            "started": min(ts) if ts else None, "ended": max(ts) if ts else None,
            "assistant_messages": len(usage_by_id), "tool_calls": dict(Counter(s["tool"] for s in steps)),
            "steps": steps, "tokens": {"input": tok("input_tokens"), "output": tok("output_tokens"),
            "cache_read": tok("cache_read_input_tokens")}, "verdict": verdict}


def import_run(args):
    d = Path(args.dir); out = Path(args.data) / "runs"; out.mkdir(parents=True, exist_ok=True)
    tel = json.loads((d / "telemetry.json").read_text()) if (d / "telemetry.json").exists() else {}
    # dev:run does not collect transcripts; they stay in the (stopped) container, so copy them out by container id
    if not (d / "transcripts").exists() and tel.get("containerId"):
        r = subprocess.run(["docker", "cp", f"{tel['containerId']}:/home/coder/.claude/projects/-workspace", str(d / "transcripts")],
                           capture_output=True, text=True)
        print("transcripts:", "copied from container " + tel["containerId"] if r.returncode == 0 else "NOT available: " + r.stderr.strip()[:120])
    log = (d / "run.log").read_text() if (d / "run.log").exists() else ""
    plan = (d / "plan.md").read_text() if (d / "plan.md").exists() else None
    stages = sorted((parse_transcript(p) for p in (d / "transcripts").glob("*.jsonl")), key=lambda s: s["started"] or "")
    # problem: the review prompt carries "Issue: <title>\n\nDescription:\n<body>\n\nPlanning defined ..."
    problem = {"title": tel.get("title"), "description": None}
    for s in stages:
        mt = re.search(r"Description:\n(.*?)\n\n(?:Planning defined|## Planning)", s["first_prompt"], re.S)
        if mt: problem["description"] = mt.group(1).strip(); break
    plan_meta = None
    if plan:
        mt = re.search(r"<!--\s*ai-implement-planning(.*?)-->", plan, re.S)
        plan_meta = {"block": mt.group(1).strip()} if mt else {}
    # invocation lines in run.log: only implementation and review emit one here, in that order
    inv = [dict(result=m[0], turns=int(m[1]), duration=m[2], cost_reported_usd=float(m[3]), tokens_in=m[4], tokens_out=m[5])
           for m in re.findall(r"\[claude\] result=(\w+) turns=(\d+) duration=(\S+) cost=\$([\d.]+) tokens=(\S+?)/(\S+) ", log)]
    final = re.search(r"full loop complete: (.*)", log)
    impl = [s for s in stages if s["stage"] == "implementation"]; rev = [s for s in stages if s["stage"] == "review"]
    passes = []
    for i in range(max(len(impl), len(rev))):
        v = (rev[i]["verdict"] if i < len(rev) else None) or {}
        passes.append({"pass": i + 1, "implement": impl[i]["file"] if i < len(impl) else None,
                       "review": rev[i]["file"] if i < len(rev) else None,
                       "approved": v.get("approved"), "score": v.get("score"),
                       "blocking_issues": v.get("blocking_issues"), "feedback": v.get("feedback")})
    # coding agent per stage: no attribution reached us (telemetry says so), so this is inferred and labelled
    for s in stages:
        s["agent"] = {"name": "claude-code", "source": "inferred: transcript format",
                      "attribution_available": tel.get("latestInvocationAttribution") is not None}
    rec = {"run_id": tel.get("runId") or d.name, "source": "dev-run-dir", "dir": str(d), "identifier": tel.get("identifier"),
           "started_at": tel.get("startedAt"), "ended_at": tel.get("endedAt"), "duration_ms": tel.get("durationMs"),
           "exit_code": tel.get("exitCode"), "outcome": final.group(1).strip() if final else None,
           "problem": problem, "plan": {"present": plan is not None, "text": plan, **(plan_meta or {})},
           "stages": [{k: v for k, v in s.items() if k != "first_prompt"} for s in stages],
           "passes": passes, "invocations_from_log": inv, "diff": (d / "changes.diff").read_text() if (d / "changes.diff").exists() else None}
    p = out / f"{rec['run_id']}.json"; p.write_text(json.dumps(rec, indent=1)); print(f"imported -> {p}")



# ---------------------------------------------------------------- import-events (callbacks -> run records)
# ---------------------------------------------------------------- external review findings
# What the implementer was handed as external review feedback. Format taken from AI-Implement's own
# formatters (formatReviewLedgerForPrompt, formatExternalFindingWithKey in post-push-review.ts), not
# from a real run: no run of ours has reached that step. Same limits as any prompt scraping: only what
# survived the orchestrator's filters is here, with no author, timestamp or thread state.
_EXT_HEAD = re.compile(r"^(Required|Unresolved) external review findings:|^Advisory external review findings[^\n]*:", re.M)
_EXT_ENTRY = re.compile(r"^\[(?P<key>[^\]\s]+)\][ \t]+(?P<rest>\S.*)$", re.M)
_SEVERITIES = ("blocking", "medium", "minor")


def parse_external_findings(prompt):
    """Findings from the external-review sections of one prompt string. Pure. Returns a list of dicts."""
    out = []
    if not isinstance(prompt, str): return out
    for hm in _EXT_HEAD.finditer(prompt):
        advisory = hm.group(0).startswith("Advisory")
        rest = prompt[hm.end():]
        stop = re.search(r"^## |\n\n(?:Required|Unresolved|Advisory) external review findings", rest, re.M)
        section = rest[: stop.start()] if stop else rest
        entries = list(_EXT_ENTRY.finditer(section))
        for i, m in enumerate(entries):
            body_text = section[m.end(): entries[i + 1].start() if i + 1 < len(entries) else len(section)].strip("\n")
            toks = m.group("rest").split()
            sev_i = next((j for j, t in enumerate(toks) if t in _SEVERITIES), None)
            if sev_i is None: continue  # not a finding header
            loc = toks[sev_i + 1] if len(toks) > sev_i + 1 else None
            path, _, line = (loc or "").partition(":") if loc and ":" in loc and loc.rsplit(":", 1)[1].isdigit() else (loc, "", "")
            url = None
            lines = body_text.splitlines()
            if lines and lines[-1].startswith("URL: "): url = lines.pop()[5:].strip()
            out.append({"key": m.group("key"), "key_is_stable": not re.fullmatch(r"external-\d+", m.group("key")),
                        "source": toks[0], "provenance": " ".join(toks[1:sev_i]) or None, "severity": toks[sev_i],
                        "path": path or None, "line": int(line) if line else None, "advisory": advisory,
                        "body": "\n".join(lines).strip(), "url": url})
    return out


def collect_external_review(steps, result):
    """Everything the callbacks show about external review: the findings text the implementer received,
    the dispositions it reported back, and the pending-review flags. Pure."""
    found, seen = [], set()
    for sid, st in steps.items():
        if st.get("status") == "running": continue
        for field, val in (st.get("inputs") or {}).items():
            for f in parse_external_findings(val):
                k = (sid, f["key"], f["body"][:60])
                if k in seen: continue
                seen.add(k); found.append({**f, "step": sid, "input_field": field})
    res = result or {}
    disp = [d for d in (res.get("findingDispositions") or []) if isinstance(d, dict)]
    by_key = {d.get("findingKey"): d for d in disp}
    for f in found:
        d = by_key.get(f["key"]) if f["key_is_stable"] else None
        f["disposition"] = d.get("disposition") if d else None
        f["disposition_reason"] = d.get("reason") if d else None
    internal = [x for x in (res.get("internalFindings") or []) if isinstance(x, dict)]
    pps = (steps.get("post-push-review") or {}).get("outputs") or {}
    return {"findings": found, "dispositions": disp, "unmatched_dispositions": [d for d in disp if d.get("findingKey") not in {f["key"] for f in found}],
            "internal_findings": internal or pps.get("internalFindings") or [],
            "external_review_pending": res.get("externalReviewPending"), "reviewed_head_sha": res.get("reviewedHeadSha") or pps.get("reviewedHeadSha"),
            "post_push_review": {"status": (steps.get("post-push-review") or {}).get("status"), "termination_reason": pps.get("terminationReason")} if "post-push-review" in steps else None,
            "source": "implementer prompt and result callback, not GitHub",
            "limits": "only findings that reached the implementer; no author, timestamp or thread state; wording of the prompt is parsed, so a changed format breaks it"}


def build_event_runs(data, plan_file=None, notes=None):
    """Build one run record per callback run key from events.jsonl. Pure: writes nothing."""
    from datetime import datetime
    recs = []
    ev_path = Path(data) / "events.jsonl"
    evs = [json.loads(l) for l in ev_path.read_text().splitlines()] if ev_path.exists() else []
    resp = {e["seq"]: e["response"] for e in evs if "response" in e}
    groups = {}
    for e in evs:
        if "path" in e: groups.setdefault(e.get("run_key") or "unknown", []).append(e)
    secs = lambda a, b: round((datetime.fromisoformat(b.replace("Z", "+00:00")) - datetime.fromisoformat(a.replace("Z", "+00:00"))).total_seconds(), 1) if a and b else None
    for key, req in groups.items():
        if not any(e["path"] == "/runner/progress" for e in req):
            if notes is not None: notes.append(f"run {key}: no step reports (only {sorted({e['path'] for e in req})}) - skipped")
            continue
        steps = {}  # the latest report per step id wins; "running" precedes "passed"
        for e in req:
            if e["path"] == "/runner/progress": st = e["body"]["step"]; steps[st["id"]] = st
        plan = next((resp[e["seq"]].get("planning_context") for e in req if e["path"].startswith("/runner/planning-context")
                     and resp.get(e["seq"], {}).get("planning_context")), None)
        if plan is None and plan_file: plan = Path(plan_file).read_text()
        result = next((e["body"] for e in req if e["path"] == "/runner/result"), None)
        pipeline = [{"id": i, "status": st["status"], "started": st.get("started_at"), "ended": st.get("ended_at"),
                     "seconds": secs(st.get("started_at"), st.get("ended_at"))} for i, st in steps.items()]
        stages, problem = [], {"title": None, "description": None}
        for sid, st in steps.items():
            mt = re.fullmatch(r"(implement|review)\.(\d+)", sid)
            if not mt or st["status"] == "running": continue
            tel, inp = (st["outputs"].get("telemetry") or {}), st.get("inputs") or {}
            tools = [(t.split(" ", 1) + [""])[:2] for t in (tel.get("toolTrace") or [])]
            if mt.group(1) == "review" and inp.get("issueTitle"):
                problem = {"title": inp.get("issueTitle"), "description": inp.get("issueDescription")}
            stages.append({"stage": "implementation" if mt.group(1) == "implement" else "review", "pass": int(mt.group(2)),
                           "agent": {"name": "claude-code", "source": "inferred: not in callbacks", "attribution_available": False},
                           "models": [inp["model"]] if inp.get("model") else [], "assistant_messages": tel.get("numTurns"),
                           "tool_calls": dict(Counter(t[0] for t in tools)),
                           "steps": [{"tool": t[0], "detail": t[1][:110]} for t in tools],
                           "tokens": {"input": tel.get("tokensIn"), "output": tel.get("tokensOut"), "cache_read": tel.get("cacheReadTokens")},
                           "duration_s": round((tel.get("durationMs") or 0) / 1000), "cost_reported_usd": tel.get("costUsd"),
                           "outcome": tel.get("outcome"), "started": st.get("started_at"), "ended": st.get("ended_at"), "max_turns": inp.get("maxTurns")})
        loop = (steps.get("feedback-loop") or {}).get("outputs") or {}
        passes = []
        for ps in loop.get("passes") or []:
            r = (steps.get(f"review.{ps['iteration']}") or {}).get("outputs") or {}
            passes.append({"pass": ps["iteration"], "implement": f"implement.{ps['iteration']}", "review": f"review.{ps['iteration']}",
                           "approved": ps.get("reviewApproved"), "score": r.get("score"), "blocking_issues": r.get("issues"),
                           "feedback": r.get("feedback"), "cost_usd": round((ps.get("costUsd") or 0) + (ps.get("reviewCostUsd") or 0), 4)})
        times = [x for p_ in pipeline for x in (p_["started"], p_["ended"]) if x]
        rec = {"run_id": f"events-{key}", "source": "callbacks", "identifier": None, "started_at": min(times) if times else None,
               "ended_at": max(times) if times else None, "duration_ms": int(1000 * (secs(min(times), max(times)) or 0)) if times else None,
               "outcome": f"{(result or {}).get('outcome')} ({loop.get('terminationReason')})", "problem": problem,
               "result_outcome": (result or {}).get("outcome"), "termination_reason": loop.get("terminationReason"),
               "plan": {"present": bool(plan), "text": plan, "source": "orchestrator /runner/planning-context"},
               "pipeline": pipeline, "stages": stages, "passes": passes,
               "invocations_from_log": [{"cost_reported_usd": s_["cost_reported_usd"]} for s_ in stages if s_["cost_reported_usd"] is not None],
               "result_summary": {k: (v if k != "comments" else f"{len(v)} comment(s)") for k, v in (result or {}).items()},
               "callbacks": dict(Counter(e["path"] for e in req)),
               "external_review": collect_external_review(steps, result)}
        recs.append(rec)
    return recs


def import_events(args):
    out = Path(args.data) / "runs"; out.mkdir(parents=True, exist_ok=True); notes = []
    for rec in build_event_runs(args.data, args.plan_file, notes):
        pth = out / f"{rec['run_id']}.json"; pth.write_text(json.dumps(rec, indent=1)); print(f"imported -> {pth}")
    for n in notes: print(n)


def load_runs(data, plan_file=None):
    """All runs: built live from callback events, plus records stored by import-run. Live wins on a clash."""
    runs = {r["run_id"]: r for r in build_event_runs(data, plan_file)}
    for p in sorted((Path(data) / "runs").glob("*.json")):
        r = json.loads(p.read_text()); runs.setdefault(r["run_id"], r)
    return sorted(runs.values(), key=lambda r: r.get("started_at") or "")


def run_summary(r):
    ps = r.get("passes") or []
    return {"run_id": r["run_id"], "source": r["source"], "identifier": r.get("identifier"), "title": (r.get("problem") or {}).get("title"),
            "outcome": r.get("outcome"), "started_at": r.get("started_at"), "duration_ms": r.get("duration_ms"),
            "passes": len(ps), "first_pass_approved": ps[0].get("approved") if ps else None,
            "eventually_approved": any(p.get("approved") for p in ps) if ps else None, "planned": bool((r.get("plan") or {}).get("present")),
            "models": sorted({m for s_ in r.get("stages", []) for m in s_.get("models", [])}),
            "agents": sorted({(s_.get("agent") or {}).get("name") for s_ in r.get("stages", []) if s_.get("agent")}),
            "reported_cost_usd": round(sum(i["cost_reported_usd"] for i in r.get("invocations_from_log", [])), 4) or None}


def harness_metrics(tele):
    """Harness-level facts from OTLP, for the run's metrics. Absent telemetry is reported as such."""
    if not tele: return {"observed": False, "reason": "no OTLP telemetry received for this run (harness exporter not enabled or not pointed here)"}
    t = otlp.summarize(tele, detail=False)
    return {"observed": True, "sessions": len(t["sessions"]), "api_requests": t["api"]["requests"], "api_errors": t["api"]["errors"],
            "tokens": t["api"]["tokens"], "cost_usd_estimated": t["api"]["cost_usd_estimated"], "api_duration_ms": t["api"]["duration_ms"]["total"],
            "tool_calls": t["tools"]["calls"], "tool_failures": t["tools"]["failures"], "tools": {k: v["calls"] for k, v in t["tools"]["by_tool"].items()},
            "basis": "OTLP from the harness; cost is the harness's own estimate"}


def external_review_metrics(r):
    er = r.get("external_review")
    if er is None: return {"observed": False, "reason": "record has no callback steps (dev-run import)"}
    fs = er["findings"]
    return {"observed": True, "findings_seen_by_implementer": len(fs), "blocking": sum(f["severity"] == "blocking" for f in fs),
            "advisory": sum(bool(f["advisory"]) for f in fs), "by_source": dict(Counter(f["source"] for f in fs)),
            "dispositions": dict(Counter(f["disposition"] for f in fs if f["disposition"])),
            "without_disposition": sum(1 for f in fs if f["key_is_stable"] and not f["disposition"]),
            "review_pending_at_end": er["external_review_pending"], "basis": er["source"]}


def run_metrics(r, tele=None):
    """Facts about ONE run: approval, passes, cost, outcome, external review, harness telemetry. No rates and no timing or tool counts
    (the trajectory has those; fleet-level numbers come from the orchestrator's get_fleet_report and get_issue_report_card)."""
    ps, stages = r.get("passes") or [], r.get("stages") or []
    approved_at = next((p["pass"] for p in ps if p.get("approved")), None)
    num = lambda xs: sum(x for x in xs if isinstance(x, (int, float)))
    def per_stage(kind, f):
        return round(num(f(s_) for s_ in stages if s_["stage"] == kind), 4)
    inv = [i["cost_reported_usd"] for i in r.get("invocations_from_log", []) if i.get("cost_reported_usd") is not None]
    stage_costed = any(s_.get("cost_reported_usd") is not None for s_ in stages)
    if stage_costed: cost = {k: per_stage(k, lambda s_: s_.get("cost_reported_usd")) for k in ("implementation", "review")}
    elif len(inv) == 2: cost = {"implementation": round(inv[0], 4), "review": round(inv[1], 4)}  # run.log lists implementation then review
    else: cost = {"implementation": None, "review": None}
    cost_known = stage_costed or bool(inv)
    tok = lambda key: int(num(s_.get("tokens", {}).get(key) for s_ in stages))
    reason = r.get("termination_reason")
    failure = None if approved_at else (reason or r.get("result_outcome") or r.get("outcome") or "unknown")
    return {
        "run_id": r["run_id"], "source": r["source"],
        "approval": {"first_pass_approved": ps[0].get("approved") if ps else None, "eventually_approved": approved_at is not None if ps else None,
                     "passes": len(ps), "passes_to_approval": approved_at, "final_score": ps[-1].get("score") if ps else None,
                     "blocking_issues_per_pass": [len(p.get("blocking_issues") or []) for p in ps]},
        "planning": {"planned": bool((r.get("plan") or {}).get("present")), "source": (r.get("plan") or {}).get("source")},
        "cost": {"reported_usd": round(num(inv) if not stage_costed else cost["implementation"] + cost["review"], 4) if cost_known else None,
                 "by_stage_usd": cost if cost_known else None,
                 "by_pass_usd": [p.get("cost_usd") for p in ps] if any("cost_usd" in p for p in ps) else None,
                 "tokens": {"input": tok("input"), "output": tok("output"), "cache_read": tok("cache_read"),
                            "note": "callback input_tokens includes cache_read; harness_telemetry.tokens.input excludes it (checked on run r2: 54132 + 379072 = 433204)"},
                 "basis": "Claude Code's own estimate at Claude prices, not the provider's bill" if cost_known else None},
        "outcome": {"result": r.get("outcome"), "failure_type": failure},
        "models": sorted({m for s_ in stages for m in s_.get("models", [])}),
        "agents": sorted({(s_.get("agent") or {}).get("name") for s_ in stages if s_.get("agent")}), "agent_source": "inferred",
        "external_review": external_review_metrics(r),
        "harness_telemetry": harness_metrics(tele),
        "merged": {"value": None, "reason": "not observable here; the orchestrator's get_issue_report_card has merge state"},
        "escaped_review": {"value": None, "reason": "not observable here; the orchestrator's get_issue_report_card has the review-escape flag"},
    }


def read_events(data, run=None, since=0, limit=500):
    ev_path = Path(data) / "events.jsonl"
    evs = [json.loads(l) for l in ev_path.read_text().splitlines()] if ev_path.exists() else []
    keep = {e["seq"] for e in evs if "path" in e and (run is None or e.get("run_key") == run) and e["seq"] > since}
    return [e for e in evs if e["seq"] in keep][: limit * 2]


# ---------------------------------------------------------------- report
def report(args):
    data = Path(args.data); runs = [json.loads(p.read_text()) for p in sorted((data / "runs").glob("*.json"))]
    for r in runs:
        print(f"\n=== run {r['run_id']}  [{r['identifier']}]  outcome: {r['outcome']}  duration: {round((r['duration_ms'] or 0)/1000)}s")
        print(f"PROBLEM  {r['problem']['title']}\n  {(r['problem']['description'] or '(not found)')[:300]}")
        print(f"PLAN     present={r['plan']['present']}  " + (r['plan'].get('block', '').replace('\n', ' | ')[:160] if r['plan']['present'] else ""))
        if r.get("pipeline"):
            print("PIPELINE " + "  ".join(f"{p['id']}[{p['status'][:4]}{'' if p['seconds'] is None else ' ' + str(p['seconds']) + 's'}]" for p in r["pipeline"] if p["status"] != "running"))
        for s in r["stages"]:
            if s.get("duration_s") is not None: print(f"TIMING   {s['stage']} pass {s.get('pass')}: {s['duration_s']}s, outcome={s.get('outcome')}, reported cost=${s.get('cost_reported_usd')}")
        for s in r["stages"]:
            print(f"STAGE    {s['stage']:<15} agent={s['agent']['name']} ({s['agent']['source']}) models={s['models']} "
                  f"msgs={s['assistant_messages']} tools={s['tool_calls']} tokens={s['tokens']}")
            for i, st in enumerate(s["steps"][: args.steps], 1): print(f"           {i:>2}. {st['tool']:<16} {st['detail']}")
            if len(s["steps"]) > args.steps: print(f"           ... {len(s['steps']) - args.steps} more")
        for p in r["passes"]:
            print(f"PASS {p['pass']}   approved={p['approved']} score={p['score']} blocking={len(p['blocking_issues'] or [])}  {str(p['feedback'] or '')[:200]}")
    ev = data / "events.jsonl"
    n = Counter(e["path"] for e in (json.loads(l) for l in ev.read_text().splitlines()) if "path" in e) if ev.exists() else Counter()
    print("\n=== CALLBACK EVENTS RECEIVED BY THE PROXY\n" + (json.dumps(dict(n), indent=1) if n else "none"))
    print("\n=== NOT OBSERVED\n- merge_rate, escape_rate: need GitHub merge tracking (not in a dev:run)\n"
          "- agent/provider/model attribution: absent (latestInvocationAttribution null); agent is inferred, model read from transcripts\n"
          "- planning-stage cost/tokens line: run.log has invocation lines for implementation and review only\n"
          "- reported cost is Claude Code's estimate at Claude prices, not the provider's bill")


def attach_transcripts(args):
    """Store a run's harness transcripts under the run so the trajectory endpoints can read them. Joins on session id."""
    key = args.run.removeprefix("events-")
    redact_text = lambda t: SECRET_RE.sub("[redacted]", t)
    ids = trajectory.attach_container(args.data, key, args.container, redact_text) if args.container else trajectory.attach(args.data, key, args.paths, redact_text)
    print(f"attached {len(ids)} transcript(s) to run {key}: {', '.join(f'{i[:8]} ({h})' for i, h in ids)} -> {trajectory.dir_for(args.data, key)}")


def main():
    ap = argparse.ArgumentParser(); ap.add_argument("--data", default=str(Path(__file__).parent / "data"))
    sp = ap.add_subparsers(dest="cmd", required=True)
    s = sp.add_parser("serve"); s.add_argument("--host", default="127.0.0.1"); s.add_argument("--port", type=int, default=8090)
    s.add_argument("--upstream", default=None)
    s.add_argument("--plan-file", default=None, help="simulate the orchestrator: serve this file as GET /runner/planning-context")
    s.set_defaults(fn=serve)
    i = sp.add_parser("import-run"); i.add_argument("dir"); i.set_defaults(fn=import_run)
    e = sp.add_parser("import-events"); e.add_argument("--plan-file", default=None); e.set_defaults(fn=import_events)
    r = sp.add_parser("report"); r.add_argument("--steps", type=int, default=12); r.set_defaults(fn=report)
    t = sp.add_parser("attach-transcripts", help="store a run's Claude Code transcripts (.jsonl) under the run")
    t.add_argument("--run", required=True, help="run key (r2) or run id (events-r2)")
    t.add_argument("--container", default=None, help="copy them out of this (stopped) runner container")
    t.add_argument("paths", nargs="*", help="transcript files or folders")
    t.set_defaults(fn=attach_transcripts)
    a = ap.parse_args(); a.fn(a)


if __name__ == "__main__":
    main()
