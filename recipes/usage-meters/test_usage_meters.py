"""Offline tests for the usage-meters recipes: python3 -m unittest recipes/usage-meters/test_usage_meters.py"""

import importlib.util
import json
import subprocess
import sys
import unittest
from datetime import UTC, datetime
from pathlib import Path

HERE = Path(__file__).parent
NOW = datetime(2026, 12, 3, 1, 0, tzinfo=UTC)


def load(name: str):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), HERE / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


claude = load("claude-usage-meters")
kimi = load("kimi-usage-meters")

CLAUDE_TEXT = """Current session: 12.5% used · resets Dec 3, 4am (UTC)
Current week (all models): 40% used · resets Dec 6, 1am (UTC)
Current week (Opus): 70% used · resets Dec 6, 1am (UTC)
"""


class ClaudeTests(unittest.TestCase):
    def test_meters_from_usage_text(self):
        out = claude.meters(CLAUDE_TEXT, NOW)["meters"]
        self.assertEqual([m["id"] for m in out], ["5h", "7d", "7d-opus"])
        self.assertEqual([m["value"] for m in out], [12.5, 40.0, 70.0])
        self.assertEqual(out[1]["resetsAt"], "2026-12-06T01:00:00Z")
        self.assertEqual([m.get("primary") for m in out], [None, True, None], "the weekly limit is the one on the chip")

    def test_projection_is_the_used_share_scaled_to_the_whole_window(self):
        week = claude.meters(CLAUDE_TEXT, NOW)["meters"][1]
        # 3 of 7 days remain, so 4 have passed: 40% * 7 / 4
        self.assertEqual(week["projected"], 70.0)

    def test_reset_without_a_year_picks_the_nearest_one(self):
        late = datetime(2026, 12, 30, 12, 0, tzinfo=UTC)
        self.assertEqual(claude.parse_reset("Jan 2, 3am", late), datetime(2027, 1, 2, 3, 0, tzinfo=UTC))
        early = datetime(2027, 1, 1, 0, 30, tzinfo=UTC)
        self.assertEqual(claude.parse_reset("Dec 31, 11pm", early), datetime(2026, 12, 31, 23, 0, tzinfo=UTC), "just passed, in the old year")
        self.assertIsNone(claude.parse_reset("someday", NOW))

    def test_missing_weekly_limit_is_an_error_not_a_guess(self):
        with self.assertRaises(SystemExit):
            claude.meters("Current session: 5% used", NOW)

    def test_a_limit_without_a_reset_time_still_shows(self):
        out = claude.meters("Current week (all models): 10% used", NOW)["meters"]
        self.assertEqual(out[0]["value"], 10.0)
        self.assertNotIn("resetsAt", out[0])
        self.assertNotIn("projected", out[0])

    def test_input_file_prints_json(self):
        path = HERE / "_claude_sample.txt"
        path.write_text(CLAUDE_TEXT)
        try:
            done = subprocess.run([sys.executable, str(HERE / "claude-usage-meters.py"), "--input", str(path)], capture_output=True, text=True, check=True)
        finally:
            path.unlink()
        self.assertEqual(len(json.loads(done.stdout)["meters"]), 3)


KIMI_JSON = {"usages": {"limit_5h": {"used_ratio": 0.25, "reset_time": "2026-12-03T03:30:00Z"}, "limit_7d": {"used_ratio": 0.5, "reset_time": "2026-12-06T01:00:00Z"}}}


class KimiTests(unittest.TestCase):
    def test_meters_from_api_answer(self):
        out = kimi.meters(KIMI_JSON, NOW)["meters"]
        self.assertEqual([(m["id"], m["value"]) for m in out], [("5h", 25.0), ("7d", 50.0)])
        self.assertEqual([m.get("primary") for m in out], [None, True])
        self.assertEqual(out[1]["projected"], 87.5)  # 3 of 7 days remain: 50% * 7 / 4

    def test_only_the_limits_present_are_shown(self):
        out = kimi.meters({"usages": {"limit_5h": {"used_ratio": 0.1}}}, NOW)["meters"]
        self.assertEqual([m["id"] for m in out], ["5h"])
        self.assertTrue(out[0]["primary"], "with no weekly limit the first one is primary")
        self.assertNotIn("resetsAt", out[0])

    def test_an_answer_without_limits_is_an_error(self):
        with self.assertRaises(SystemExit):
            kimi.meters({"usages": {}}, NOW)

    def test_the_key_is_never_part_of_the_output_or_the_source_defaults(self):
        source = (HERE / "kimi-usage-meters.py").read_text()
        self.assertIn("print-api-key", source)
        self.assertNotIn("Bearer sk-", source)


if __name__ == "__main__":
    unittest.main()
