import gzip
import json
import tempfile
import unittest

import helpers  # noqa: F401  (sets up sys.path)
import otlp
from helpers import otlp_logs, otlp_metric, otlp_span


class DecodeBody(unittest.TestCase):
    def test_json_is_accepted(self):
        payload, err = otlp.decode_body(b'{"resourceLogs": []}', "application/json")
        self.assertIsNone(err)
        self.assertEqual(payload, {"resourceLogs": []})

    def test_protobuf_is_refused_with_the_fix(self):
        payload, err = otlp.decode_body(b"\x0a\x00", "application/x-protobuf")
        self.assertIsNone(payload)
        self.assertIn("http/json", err)

    def test_gzip_is_unpacked(self):
        payload, err = otlp.decode_body(gzip.compress(b'{"a": 1}'), "application/json", "gzip")
        self.assertIsNone(err)
        self.assertEqual(payload, {"a": 1})

    def test_garbage_is_an_error_not_an_exception(self):
        payload, err = otlp.decode_body(b"not json", "application/json")
        self.assertIsNone(payload)
        self.assertIn("not JSON", err)


class Normalize(unittest.TestCase):
    def test_logs_carry_run_key_session_and_attributes(self):
        recs = otlp.normalize("log", otlp_logs("r1", "sess-a", [("api_request", 1_767_225_600_000_000_000, {"input_tokens": 5, "success": True})]))
        self.assertEqual(len(recs), 1)
        r = recs[0]
        self.assertEqual((r["signal"], r["name"], r["run_key"], r["session_id"]), ("log", "api_request", "r1", "sess-a"))
        self.assertEqual(r["attrs"]["input_tokens"], 5)
        self.assertIs(r["attrs"]["success"], True)
        self.assertTrue(r["ts"].startswith("2026-01-01T00:00:00"))

    def test_run_key_falls_back_to_session_id(self):
        payload = otlp_logs("ignored", "sess-b", [("x", 1, {})])
        payload["resourceLogs"][0]["resource"]["attributes"] = []
        self.assertEqual(otlp.normalize("log", payload)[0]["run_key"], "sess-b")

    def test_metrics_and_spans(self):
        m = otlp.normalize("metric", otlp_metric("r1", "token.usage", 7.0, {"type": "input"}))[0]
        self.assertEqual((m["name"], m["value"], m["temporality"], m["attrs"]["type"]), ("token.usage", 7.0, "delta", "input"))
        s = otlp.normalize("span", otlp_span("r1", "llm_request", 1_000_000_000, 3_500_000_000))[0]
        self.assertEqual((s["name"], s["duration_ms"]), ("llm_request", 2500.0))

    def test_redact_hook_is_applied_to_attributes(self):
        recs = otlp.normalize("log", otlp_logs("r1", "s", [("x", 1, {"secret": "hunter2"})]), redact=lambda d: {k: "[redacted]" for k in d})
        self.assertEqual(recs[0]["attrs"], {"event.name": "[redacted]", "session.id": "[redacted]", "secret": "[redacted]"})

    def test_unreadable_input_yields_nothing(self):
        self.assertEqual(otlp.normalize("log", {}), [])
        self.assertEqual(otlp.normalize("metric", {"resourceMetrics": [{"scopeMetrics": [{"metrics": [{"name": "x"}]}]}]}), [])


class StoreAndSummary(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        events = [("claude_code.api_request", 1_000_000_000, {"model": "m", "input_tokens": 10, "output_tokens": 2, "cache_read_tokens": 4, "cost_usd": 0.5, "duration_ms": 1000, "ttft_ms": 200}),
                  ("api_request", 2_000_000_000, {"model": "m", "input_tokens": 20, "output_tokens": 3, "cost_usd": 0.25, "duration_ms": 3000}),
                  ("tool_result", 3_000_000_000, {"tool_name": "Bash", "success": "true", "duration_ms": 50}),
                  ("tool_result", 4_000_000_000, {"tool_name": "Bash", "success": "false", "duration_ms": 70}),
                  ("api_error", 5_000_000_000, {"status_code": "529"})]
        state = {"seq": 0}
        otlp.append(self.dir, otlp.normalize("log", otlp_logs("r1", "sess-a", events)), state)
        otlp.append(self.dir, otlp.normalize("metric", otlp_metric("r1", "claude_code.token.usage", 30.0, {"type": "input", "session.id": "sess-a"})), state)
        otlp.append(self.dir, otlp.normalize("log", otlp_logs("other", "sess-z", [("api_request", 1, {"input_tokens": 99})])), state)
        self.recs = otlp.load(self.dir)

    def test_records_are_sequenced_and_grouped_by_run(self):
        self.assertEqual([r["seq"] for r in self.recs], list(range(1, len(self.recs) + 1)))
        self.assertEqual({g["run_key"] for g in otlp.groups(self.recs)}, {"r1", "other"})

    def test_for_run_accepts_the_events_prefix_and_session_ids(self):
        self.assertEqual(len(otlp.for_run(self.recs, "r1")), 6)
        self.assertEqual(len(otlp.for_run(self.recs, "events-r1")), 6)
        self.assertEqual(len(otlp.for_run(self.recs, "sess-z")), 1)

    def test_summary_counts_with_and_without_the_vendor_prefix(self):
        s = otlp.summarize(otlp.for_run(self.recs, "r1"))
        self.assertEqual(s["api"]["requests"], 2)
        self.assertEqual(s["api"]["tokens"], {"input": 30, "output": 5, "cache_read": 4, "cache_creation": 0})
        self.assertAlmostEqual(s["api"]["cost_usd_estimated"], 0.75)
        self.assertEqual(s["api"]["errors"], 1)
        self.assertEqual(s["api"]["errors_by_status"], {"529": 1})
        self.assertEqual(s["tools"]["calls"], 2)
        self.assertEqual(s["tools"]["failures"], 1)
        self.assertEqual(s["tools"]["by_tool"]["Bash"]["duration_ms"], 120)
        self.assertEqual(s["metrics"]["token.usage[input]"]["value"], 30.0)

    def test_delta_points_add_and_cumulative_points_keep_the_largest(self):
        recs = otlp.normalize("metric", otlp_metric("r", "cost.usage", 1.0, temporality=1)) + otlp.normalize("metric", otlp_metric("r", "cost.usage", 2.0, temporality=1))
        self.assertEqual(otlp.summarize(recs)["metrics"]["cost.usage"]["value"], 3.0)
        recs = otlp.normalize("metric", otlp_metric("r", "cost.usage", 1.0, temporality=2)) + otlp.normalize("metric", otlp_metric("r", "cost.usage", 2.0, temporality=2))
        self.assertEqual(otlp.summarize(recs)["metrics"]["cost.usage"]["value"], 2.0)

    def test_empty_summary_does_not_invent_numbers(self):
        s = otlp.summarize([])
        self.assertEqual(s["api"]["requests"], 0)
        self.assertIsNone(s["api"]["cost_usd_estimated"])


if __name__ == "__main__":
    unittest.main()
