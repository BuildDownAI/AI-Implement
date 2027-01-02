import json
import pathlib
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request

import helpers
import observer
from helpers import FAKE, claude_session, otlp_logs

ROOT = pathlib.Path(helpers.__file__).resolve().parent.parent
SID = "33333333-aaaa-bbbb-cccc-000000000003"


class ExternalFindings(unittest.TestCase):
    PROMPT = """Fix the review findings.

Required external review findings:
[external-1] review-contract blocking src/api/handler.ts:42
Missing null check on the request body.

It can throw when the body is empty.
URL: https://example.invalid/pull/7#discussion_r1

[kf-ab12cd34] github-review-thread medium src/util.ts
Rename this helper.

Advisory external review findings (do not block merge):
[kf-99ee00ff] claude-review-summary minor
Consider a comment here.

## Another section
[not-a-finding] some text
"""

    def test_findings_are_parsed_from_every_section(self):
        fs = observer.parse_external_findings(self.PROMPT)
        self.assertEqual([f["key"] for f in fs], ["external-1", "kf-ab12cd34", "kf-99ee00ff"])
        first = fs[0]
        self.assertEqual((first["source"], first["severity"], first["path"], first["line"]), ("review-contract", "blocking", "src/api/handler.ts", 42))
        self.assertIn("It can throw when the body is empty.", first["body"])
        self.assertEqual(first["url"], "https://example.invalid/pull/7#discussion_r1")
        self.assertFalse(first["key_is_stable"])
        self.assertTrue(fs[1]["key_is_stable"])
        self.assertIsNone(fs[1]["line"])
        self.assertTrue(fs[2]["advisory"])

    def test_text_without_findings_gives_nothing(self):
        self.assertEqual(observer.parse_external_findings("No unresolved external review findings."), [])
        self.assertEqual(observer.parse_external_findings(None), [])

    def test_dispositions_join_by_stable_key_and_positional_findings_stay_unjoined(self):
        steps = {"implement.2": {"status": "passed", "inputs": {"prompt": self.PROMPT}, "outputs": {}}}
        result = {"findingDispositions": [{"findingKey": "kf-ab12cd34", "disposition": "fixed", "reason": "renamed"},
                                          {"findingKey": "kf-unknown", "disposition": "invalid", "reason": "no such finding"}]}
        er = observer.collect_external_review(steps, result)
        by = {f["key"]: f["disposition"] for f in er["findings"]}
        self.assertEqual(by, {"external-1": None, "kf-ab12cd34": "fixed", "kf-99ee00ff": None})
        self.assertEqual([d["findingKey"] for d in er["unmatched_dispositions"]], ["kf-unknown"])

    def test_running_steps_are_ignored(self):
        steps = {"implement.1": {"status": "running", "inputs": {"prompt": self.PROMPT}}}
        self.assertEqual(observer.collect_external_review(steps, None)["findings"], [])


class Redaction(unittest.TestCase):
    def test_secret_shaped_values_and_keys_are_redacted(self):
        out = observer.redact({"note": "key " + FAKE, "token": "abc", "nested": [{"Authorization": "Bearer x", "ok": "fine"}]})
        self.assertEqual(out["note"], "key [redacted]")
        self.assertEqual(out["token"], "[redacted]")
        self.assertEqual(out["nested"][0], {"Authorization": "[redacted]", "ok": "fine"})


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Server(unittest.TestCase):
    """Starts the observer as a subprocess and drives it over HTTP: callbacks in, OTLP in, transcripts attached, API out."""

    @classmethod
    def setUpClass(cls):
        cls.data = tempfile.mkdtemp()
        cls.port = free_port()
        cls.proc = subprocess.Popen([sys.executable, str(ROOT / "observer.py"), "--data", cls.data, "serve", "--port", str(cls.port)],
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(50):
            try:
                cls.get("/observer/health")
                break
            except Exception:
                time.sleep(0.1)
        else:
            raise RuntimeError("observer did not start")
        cls.feed()

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate()
        cls.proc.wait(timeout=5)

    @classmethod
    def call(cls, method, path, body=None, headers=None, raw=None):
        data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        req = urllib.request.Request(f"http://127.0.0.1:{cls.port}{path}", data=data, method=method, headers={"content-type": "application/json", **(headers or {})})
        try:
            with urllib.request.urlopen(req, timeout=5) as r:
                return r.status, json.loads(r.read() or b"null")
        except urllib.error.HTTPError as e:
            try:
                return e.code, json.loads(e.read() or b"null")
            finally:
                e.close()

    @classmethod
    def get(cls, path):
        return cls.call("GET", path)

    @classmethod
    def step(cls, sid, status, inputs=None, outputs=None, start="2026-01-01T00:00:01.000Z", end="2026-01-01T00:00:20.000Z"):
        st = {"id": sid, "status": status, "started_at": start, "ended_at": None if status == "running" else end, "inputs": inputs or {}, "outputs": outputs or {}}
        return cls.call("POST", "/runner/progress", {"step": st}, {"authorization": "Bearer sim-t1-progress"})

    @classmethod
    def feed(cls):
        tel = {"numTurns": 3, "costUsd": 0.2, "tokensIn": 400, "tokensOut": 60, "toolTrace": ["Read a.py", "Bash ls"], "outcome": "success"}
        cls.step("implement.1", "running")
        cls.step("implement.1", "passed", {"model": "test-model", "maxTurns": 20, "prompt": "do it"}, {"telemetry": tel})
        cls.step("review.1", "passed", {"model": "test-model", "issueTitle": "A problem", "issueDescription": "Details", "diff": "+x"},
                 {"score": 90, "issues": [], "feedback": "good", "telemetry": {**tel, "costUsd": 0.1}})
        cls.step("feedback-loop", "passed", {}, {"terminationReason": "approved", "passes": [{"iteration": 1, "reviewApproved": True, "costUsd": 0.2, "reviewCostUsd": 0.1}]})
        cls.call("GET", "/runner/planning-context", None, {"authorization": "Bearer sim-t1-progress"})
        cls.call("POST", "/runner/result", {"outcome": "success"}, {"authorization": "Bearer sim-t1-run"})
        # harness telemetry for the same run: one API request whose tokens equal the transcript's first call
        cls.call("POST", "/v1/logs", otlp_logs("t1", SID, [("api_request", 1_767_225_603_000_000_000, {"model": "test-model", "input_tokens": 100, "output_tokens": 20, "cache_read_tokens": 40, "cost_usd": 0.01, "duration_ms": 900, "event.sequence": 1})]))
        f = pathlib.Path(cls.data) / "src" / f"{SID}.jsonl"
        f.parent.mkdir()
        f.write_text(claude_session(SID, "Implement it", [{"id": "m1", "usage": (100, 20, 40, 0), "text": "Done."}], start=2))
        subprocess.run([sys.executable, str(ROOT / "observer.py"), "--data", cls.data, "attach-transcripts", "--run", "events-t1", str(f)], check=True, capture_output=True)

    def test_run_record_is_built_from_the_callbacks(self):
        code, runs = self.get("/observer/runs")
        self.assertEqual(code, 200)
        self.assertIn("events-t1", [r["run_id"] for r in runs["runs"]])
        t1 = next(r for r in runs["runs"] if r["run_id"] == "events-t1")
        self.assertTrue(t1["first_pass_approved"])
        code, problem = self.get("/observer/runs/events-t1/problem")
        self.assertEqual(problem["problem"]["title"], "A problem")
        code, passes = self.get("/observer/runs/events-t1/passes")
        self.assertEqual(passes["passes"][0]["score"], 90)

    def test_per_run_facts_have_no_rates_timing_or_tool_counts(self):
        code, m = self.get("/observer/runs/events-t1/metrics")
        self.assertEqual(code, 200)
        self.assertTrue(m["approval"]["first_pass_approved"])
        self.assertTrue(m["harness_telemetry"]["observed"])
        self.assertNotIn("time", m)
        self.assertNotIn("tool_calls", m)

    def test_fleet_level_endpoints_are_gone(self):
        self.assertEqual(self.get("/observer/metrics")[0], 404)
        self.assertEqual(self.get("/observer/metrics?by=run")[0], 404)

    def test_the_api_is_read_only(self):
        self.assertEqual(self.call("POST", "/observer/runs", {})[0], 405)
        self.assertEqual(self.call("POST", "/observer/runs/events-t1/trajectory", {})[0], 405)

    def test_otlp_protobuf_is_refused_and_json_is_stored(self):
        code, body = self.call("POST", "/v1/logs", raw=b"\x0a\x00", headers={"content-type": "application/x-protobuf"})
        self.assertEqual(code, 415)
        self.assertIn("http/json", body["error"])
        code, t = self.get("/observer/runs/events-t1/telemetry")
        self.assertEqual((code, t["found"], t["api"]["requests"]), (200, True, 1))
        self.assertEqual(self.get("/observer/health")[1]["otlp"]["rejected"], 1)

    def test_trajectory_joins_callbacks_otlp_and_the_transcript(self):
        code, t = self.get("/observer/runs/events-t1/trajectory")
        self.assertEqual(code, 200)
        self.assertTrue(t["aligned"])
        self.assertEqual(t["extra"]["cross_check_otlp"][SID], "matched 1/1 calls")
        run = t["runs"][0]
        self.assertEqual(run["extra"]["step_id"], "implement.1")
        self.assertEqual(run["turn_cap"], 20)
        self.assertEqual(run["calls"][0]["extra"]["duration_ms"], 900)
        code, a = self.get("/observer/runs/t1/assembled-trajectory")
        self.assertEqual(code, 200)
        self.assertEqual([i["role"] for i in a["items"]], ["user", "assistant"])
        self.assertEqual({i["stage"] for i in a["items"]}, {"implementation"})

    def test_asking_for_a_trajectory_without_transcripts_says_how_to_attach(self):
        code, body = self.get("/observer/runs/events-nothing/trajectory")
        self.assertEqual(code, 404)
        self.assertIn("attach-transcripts", body["how"])
        self.assertEqual(self.get("/observer/runs/t1/trajectory?session=zzzz")[0], 404)

    def test_callback_bodies_are_redacted_in_the_event_log(self):
        self.call("POST", "/runner/progress", {"step": {"id": "x", "status": "passed", "inputs": {"note": FAKE}}}, {"authorization": "Bearer sim-t9-progress"})
        code, ev = self.get("/observer/events?run=t9")
        self.assertNotIn(FAKE, json.dumps(ev))


if __name__ == "__main__":
    unittest.main()
