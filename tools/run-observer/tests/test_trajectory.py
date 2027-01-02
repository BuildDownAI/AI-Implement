import json
import pathlib
import tempfile
import unittest

import helpers
import otlp
import trajectory as T
from helpers import FAKE, claude_session, codex_stream, mcp_call, otlp_logs

SID = "11111111-aaaa-bbbb-cccc-000000000001"
IMPLEMENT = [
    {"id": "m1", "usage": (100, 20, 40, 0), "tools": [{"id": "t1", "name": "Read", "input": {"file_path": "a.py"}, "result": "print(1)"},
                                                       {"id": "t2", "name": "Bash", "input": {"command": "ls"}, "result": "a.py"}]},
    {"id": "m2", "usage": (110, 30, 140, 0), "tools": [{"id": "t3", "name": "Write", "input": {"file_path": "a.py"}, "result": "failed", "is_error": True}]},
    {"id": "m3", "usage": (120, 10, 150, 0), "text": "Done."},
]


def session(rows_text, sid=SID):
    return T.parse_claude(rows_text, sid)


class ClaudeParsing(unittest.TestCase):
    def setUp(self):
        self.s = session(claude_session(SID, "Implement the thing", IMPLEMENT))

    def test_rows_are_grouped_into_calls_by_message_id(self):
        self.assertEqual(len(self.s["calls"]), 3)
        self.assertEqual([[t["name"] for t in c["tools"]] for c in self.s["calls"]], [["Read", "Bash"], ["Write"], []])

    def test_tool_results_attach_to_their_tool_calls(self):
        write = self.s["calls"][1]["tools"][0]
        self.assertTrue(write["is_error"])
        self.assertEqual(self.s["calls"][0]["tools"][0]["result_chars"], len("print(1)"))

    def test_input_tokens_include_the_cached_part(self):
        u = self.s["calls"][0]["usage"]
        self.assertEqual((u["input_tokens"], u["uncached_input_tokens"], u["cached_input_tokens"], u["output_tokens"]), (140, 100, 40, 20))

    def test_bookkeeping_rows_are_counted_not_shown(self):
        self.assertEqual(self.s["skipped"]["cost-state"], 1)
        self.assertEqual(self.s["skipped"]["attachment"], 1)
        roles = [i["role"] for i in self.s["items"]]
        self.assertEqual(roles.count("user"), 1)
        self.assertEqual(roles.count("tool"), 3)

    def test_detect_by_content_not_by_name(self):
        self.assertEqual(T.detect(claude_session(SID, "p", IMPLEMENT)), "claude-code")
        self.assertEqual(T.detect(codex_stream("th", [])), "codex")
        self.assertIsNone(T.detect('{"hello": 1}\nplain text\n'))


class ClaudeTrajectory(unittest.TestCase):
    def setUp(self):
        self.s = session(claude_session(SID, "Implement the thing", IMPLEMENT))

    def test_shape_and_totals(self):
        t = T.build_trajectory("run-1", [self.s])
        run = t["runs"][0]
        self.assertTrue(t["aligned"])
        self.assertEqual([c["category"] for c in run["calls"]], ["file", "edit", "reply"])
        self.assertEqual(run["context_at_start"], 140)
        self.assertEqual(run["input_tokens"], 140 + 250 + 270)
        self.assertEqual(run["output_tokens"], 60)
        self.assertEqual(t["totals"]["main_calls"], 3)
        self.assertEqual(run["ended"], "reply")

    def test_structured_output_as_last_call_counts_as_a_reply(self):
        s = session(claude_session(SID, "Review the implementation", [{"id": "m1", "usage": (1, 1, 0, 0), "tools": [{"id": "t1", "name": "StructuredOutput", "input": {"approved": True}}]}]))
        run = T.build_trajectory("r", [s])["runs"][0]
        self.assertEqual(run["ended"], "reply")
        self.assertEqual(run["extra"]["final_tool"], "StructuredOutput")
        self.assertEqual(run["extra"]["kind"], "review")

    def test_ending_on_a_tool_call_is_no_reply_and_can_hit_the_cap(self):
        s = session(claude_session(SID, "Implement", IMPLEMENT[:2]))
        stages = [{"stage": "implementation", "pass": 1, "started": "2026-01-01T00:00:00.000Z", "ended": "2026-01-01T00:01:00.000Z", "max_turns": 2}]
        run = T.build_trajectory("r", [s], stages=stages)["runs"][0]
        self.assertEqual(run["ended"], "no_reply")
        self.assertEqual((run["turn_cap"], run["hit_cap"]), (2, True))
        self.assertEqual(run["extra"]["step_id"], "implement.1")

    def test_session_filter_keeps_run_numbers(self):
        other = "22222222-aaaa-bbbb-cccc-000000000002"
        sessions = [self.s, session(claude_session(other, "Review the implementation", IMPLEMENT[2:]), other)]
        t = T.build_trajectory("r", sessions, only="2222")
        self.assertEqual([r["index"] for r in t["runs"]], [2])
        self.assertEqual(t["totals"]["runs"], 1)
        items = T.build_assembled("r", sessions, only="2222")["items"]
        self.assertEqual({i["run"] for i in items}, {2})
        self.assertEqual({i["stage"] for i in items}, {"review"})


class OtlpCrossCheck(unittest.TestCase):
    def otel(self, drop=None):
        ev = [("api_request", 1_000_000_000 + n, {"input_tokens": u[0], "output_tokens": u[1], "cache_read_tokens": u[2], "duration_ms": 100 * (n + 1), "event.sequence": n})
              for n, u in enumerate([(100, 20, 40), (110, 30, 140), (120, 10, 150)])]
        ev += [("tool_result", 2_000_000_000, {"tool_use_id": "t2", "duration_ms": 77, "success": "true", "event.sequence": 9})]
        if drop is not None: ev.pop(drop)
        return otlp.normalize("log", otlp_logs("r", SID, ev))

    def test_matching_otlp_adds_latency_and_tool_durations(self):
        s = session(claude_session(SID, "Implement", IMPLEMENT))
        t = T.build_trajectory("r", [s], self.otel())
        self.assertTrue(t["aligned"])
        self.assertEqual(t["extra"]["cross_check_otlp"][SID], "matched 3/3 calls")
        self.assertEqual(t["runs"][0]["calls"][1]["extra"]["duration_ms"], 200)
        bash = t["runs"][0]["calls"][0]["extra"]["tool_calls"][1]
        self.assertEqual((bash["name"], bash["duration_ms"], bash["success"]), ("Bash", 77, "true"))

    def test_disagreeing_otlp_is_reported_and_not_used(self):
        s = session(claude_session(SID, "Implement", IMPLEMENT))
        t = T.build_trajectory("r", [s], self.otel(drop=1))
        self.assertFalse(t["aligned"])
        self.assertIn("MISMATCH", t["extra"]["cross_check_otlp"][SID])
        self.assertNotIn("duration_ms", t["runs"][0]["calls"][0]["extra"])

    def test_no_otlp_is_not_a_problem(self):
        s = session(claude_session(SID, "Implement", IMPLEMENT))
        t = T.build_trajectory("r", [s], [])
        self.assertTrue(t["aligned"])
        self.assertEqual(t["extra"]["cross_check_otlp"][SID], "no OTLP for this session")


class CodexParsing(unittest.TestCase):
    USAGE = {"input_tokens": 1000, "cached_input_tokens": 800, "cache_write_input_tokens": 100, "output_tokens": 50, "reasoning_output_tokens": 20}

    def stream(self, **kw):
        items = [("item.completed", {"id": "i0", "type": "agent_message", "text": "Starting."})]
        items += mcp_call("i1", "repo_read_file", {"path": "a"}) + mcp_call("i2", "repo_git", {"args": ["status"]})  # sequential: two calls
        items += [("item.started", {"id": "i3", "type": "mcp_tool_call", "server": "repo", "tool": "x", "arguments": {}, "status": "in_progress"}),
                  ("item.started", {"id": "i4", "type": "mcp_tool_call", "server": "repo", "tool": "y", "arguments": {}, "status": "in_progress"}),
                  ("item.completed", {"id": "i3", "type": "mcp_tool_call", "server": "repo", "tool": "x", "arguments": {}, "result": {"content": [{"type": "text", "text": "a"}]}, "status": "completed"}),
                  ("item.completed", {"id": "i4", "type": "mcp_tool_call", "server": "repo", "tool": "y", "arguments": {}, "result": {"content": [{"type": "text", "text": "b"}]}, "status": "completed"})]  # parallel
        items += [("item.completed", {"id": "i5", "type": "agent_message", "text": "All done."})]
        return codex_stream("thread-1", items, **kw)

    def test_sequential_calls_split_and_parallel_calls_share_a_call(self):
        s = T.parse_codex(self.stream(usage=self.USAGE))
        self.assertEqual(s["session_id"], "thread-1")
        self.assertEqual([[t["name"] for t in c["tools"]] for c in s["calls"]],
                         [["mcp__repo__repo_read_file"], ["mcp__repo__repo_git"], ["mcp__repo__x", "mcp__repo__y"], []])

    def test_preamble_text_belongs_to_the_first_call(self):
        s = T.parse_codex(self.stream(usage=self.USAGE))
        first = [i for i in s["items"] if i["role"] == "assistant"][0]["content"]
        self.assertEqual([b["type"] for b in first], ["text", "tool_use"])

    def test_usage_is_per_turn_so_the_trajectory_says_unaligned(self):
        t = T.build_trajectory("r", [T.parse_codex(self.stream(usage=self.USAGE), prompt="Work on it")])
        run = t["runs"][0]
        self.assertFalse(t["aligned"])
        self.assertIn("not reported per call", t["reason"])
        self.assertTrue(all(c["input_tokens"] is None for c in run["calls"]))
        self.assertEqual((run["input_tokens"], run["output_tokens"], run["extra"]["cached_input_tokens"]), (1000, 50, 800))
        self.assertEqual(run["ended"], "reply")
        self.assertEqual(run["message"], "Work on it")

    def test_a_request_log_fills_in_per_call_usage(self):
        s = T.parse_codex(self.stream(usage=self.USAGE))
        log = [{"kind": "mcp"}] + [{"kind": "usage", "usage": {"input": 10, "cache_read": 200, "cache_write": 25, "output": 12}} for _ in range(4)]
        self.assertTrue(T.apply_gateway_usage(s, log))
        t = T.build_trajectory("r", [s])
        self.assertTrue(t["aligned"])
        self.assertEqual(t["runs"][0]["calls"][0]["input_tokens"], 235)
        self.assertEqual(t["runs"][0]["extra"]["usage_source"], "gateway request log")

    def test_a_request_log_with_the_wrong_count_is_ignored(self):
        s = T.parse_codex(self.stream(usage=self.USAGE))
        self.assertFalse(T.apply_gateway_usage(s, [{"kind": "usage", "usage": {"input": 1}}]))
        self.assertFalse(T.build_trajectory("r", [s])["aligned"])

    def test_a_failed_turn_ends_without_a_reply(self):
        s = T.parse_codex(codex_stream("th", [("item.completed", {"id": "i0", "type": "agent_message", "text": "ok"})], fail="stream disconnected"))
        run = T.build_trajectory("r", [s])["runs"][0]
        self.assertEqual(run["ended"], "no_reply")
        self.assertIn("stream disconnected", run["extra"]["failure"])

    def test_native_tool_items_are_handled(self):
        items = [("item.started", {"id": "c1", "type": "command_execution", "command": "pytest -q", "aggregated_output": "", "exit_code": None, "status": "in_progress"}),
                 ("item.completed", {"id": "c1", "type": "command_execution", "command": "pytest -q", "aggregated_output": "1 failed", "exit_code": 1, "status": "failed"}),
                 ("item.completed", {"id": "f1", "type": "file_change", "changes": [{"path": "a.py", "kind": "update"}], "status": "completed"})]
        s = T.parse_codex(codex_stream("th", items))
        self.assertEqual([c["tools"][0]["name"] for c in s["calls"]], ["command_execution", "file_change"])
        self.assertTrue(s["calls"][0]["tools"][0]["is_error"])
        self.assertEqual(T.category("command_execution"), "shell")
        self.assertEqual(T.category("file_change"), "edit")

    def test_unreadable_lines_are_ignored(self):
        s = T.parse_codex("garbage\n{not json\n" + self.stream(usage=self.USAGE))
        self.assertEqual(len(s["calls"]), 4)


class StageLabels(unittest.TestCase):
    def test_prompt_first_word_decides_without_a_label(self):
        self.assertEqual(T.kind_of({"prompt": "Review pull request #1.", "stage_label": None}), "review")
        self.assertEqual(T.kind_of({"prompt": "Work on ticket BD-1.", "stage_label": None}), "implementation")

    def test_an_explicit_label_wins(self):
        self.assertEqual(T.kind_of({"prompt": "Anything", "stage_label": "review"}), "review")
        self.assertEqual(T.kind_of({"prompt": "Review x", "stage_label": "implement"}), "implementation")
        self.assertEqual(T.kind_of({"prompt": "x", "stage_label": "plan"}), "planning")


class Attach(unittest.TestCase):
    def setUp(self):
        self.data = tempfile.mkdtemp()
        self.src = pathlib.Path(tempfile.mkdtemp())

    def test_attach_detects_format_redacts_and_loads(self):
        f = self.src / f"{SID}.jsonl"
        f.write_text(claude_session(SID, "token is " + FAKE + " here", IMPLEMENT))
        done = T.attach(self.data, "r1", [self.src], redact_text=lambda t: t.replace(FAKE, "[redacted]"))
        self.assertEqual(done, [(SID, "claude-code")])
        loaded = T.load_sessions(self.data, "r1")
        self.assertEqual(loaded[0]["prompt"], "token is [redacted] here")

    def test_a_codex_folder_layout_supplies_prompt_labels_and_request_log(self):
        stage = self.src / "02-review"
        stage.mkdir()
        (stage / "transcript.log").write_text(CodexParsing().stream(usage=CodexParsing.USAGE))
        (stage / "prompt.txt").write_text("Review pull request #1.")
        (stage / "requests.json").write_text(json.dumps([{"kind": "usage", "usage": {"input": 1, "cache_read": 2, "cache_write": 3, "output": 4}}] * 4))
        self.assertEqual(T.attach(self.data, "r2", [self.src]), [("thread-1", "codex")])
        s = T.load_sessions(self.data, "r2")[0]
        self.assertEqual((s["prompt"], s["stage_label"], s["usage_source"]), ("Review pull request #1.", "review", "gateway request log"))

    def test_an_unrecognised_file_is_refused(self):
        f = self.src / "x.jsonl"
        f.write_text('{"hello": 1}\n')
        with self.assertRaises(ValueError):
            T.attach(self.data, "r3", [f])

    def test_no_transcripts_means_no_sessions(self):
        self.assertEqual(T.load_sessions(self.data, "nope"), [])


if __name__ == "__main__":
    unittest.main()
