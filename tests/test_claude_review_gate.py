"""Exercise the actual inline review scripts without Claude or GitHub credentials."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import textwrap
import unittest


WORKFLOW = (Path(__file__).resolve().parents[1] / ".github/workflows/claude-review.yml").read_text(encoding="utf-8")


def script(name):
    step = WORKFLOW.split(f"      - name: {name}\n", 1)[1].split("\n      - ", 1)[0]
    return textwrap.dedent(step.split("        run: |\n", 1)[1])


def result(**kw):
    return dict(type="result", subtype="success", session_id="session",
                is_error=False, duration_ms=1234, num_turns=1,
                structured_output=dict(findings=[], minor=[], dropped=[], checked=0,
                                       complete=True, summary="Synthetic successful review"),
                **kw)


def error(status=None, **kw):
    return {**result(), "is_error": True, "api_error_status": status,
            "structured_output": None, **kw}


def assistant(**kw):
    return dict(type="assistant", session_id="session", parent_tool_use_id=None,
                message={"content": []}, **kw)


class GateTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.execution = self.root / "claude-execution-output.json"
        self.summary = self.root / "summary"
        self.output = self.root / "outputs"

    def run_step(self, source, **env):
        return subprocess.run([sys.executable, "-I", "-c", source],
                              cwd=self.root, capture_output=True, text=True,
                              env={**os.environ, "RUNNER_TEMP": str(self.root),
                                   "GITHUB_STEP_SUMMARY": str(self.summary),
                                   "GITHUB_OUTPUT": str(self.output),
                                   "EXECUTION_FILE": str(self.execution), **env})

    def classify(self, messages, outcome="success", conclusion="failure", **env):
        if messages is not None:
            self.execution.write_text(json.dumps(messages), encoding="utf-8")
        return self.run_step(script("Classify Claude review outcome"),
                             ACTION_OUTCOME=outcome, ACTION_CONCLUSION=conclusion, **env)

    def assert_quota(self, messages, **env):
        run = self.classify(messages, **env)
        self.assertEqual(0, run.returncode, run.stderr)
        self.assertEqual("post=false\n", self.output.read_text())
        self.assertIn("No review was posted", self.summary.read_text())
        self.assertIn("::warning::", run.stdout)
        self.assertNotIn("claude-review head=", run.stdout + self.summary.read_text())

    def assert_failure(self, messages, **env):
        run = self.classify(messages, **env)
        self.assertNotEqual(0, run.returncode, run.stdout)
        self.assertFalse(self.output.exists())
        self.assertFalse(self.summary.exists())

    def test_completed_review(self):
        run = self.classify([result()], conclusion="success")
        self.assertEqual(0, run.returncode, run.stderr)
        self.assertEqual("post=true\n", self.output.read_text())
        self.assertFalse(self.summary.exists())

    def test_terminal_http_429(self):
        self.assert_quota([error(429)])

    def test_sdk_throw_after_terminal_http_429(self):
        self.assert_quota([error(429)], outcome="failure", conclusion="")

    def test_subscription_limit_without_http_status(self):
        self.assert_quota([assistant(error="rate_limit"), error()])

    def test_auth_error(self):
        self.assert_failure([assistant(error="authentication_failed"), error(401)])

    def test_server_error_after_rate_limit(self):
        self.assert_failure([assistant(error="rate_limit"), error(529)])

    def test_previous_rate_limit_recovered(self):
        self.assert_failure([assistant(error="rate_limit"), assistant(), error()])

    def test_subagent_limit_only(self):
        self.assert_failure([{**assistant(error="rate_limit"), "parent_tool_use_id": "subagent"}, error()])

    def test_other_session_limit(self):
        self.assert_failure([{**assistant(error="rate_limit"), "session_id": "other"}, error()])

    def test_aborted_assistant(self):
        self.assert_failure([assistant(error="rate_limit", aborted=True), error()])

    def test_warning_or_rejection_event_alone(self):
        self.assert_failure([{"type": "rate_limit_event", "rate_limit_info": {"status": "rejected"}}, error()])

    def test_user_supplied_rate_limit_prose(self):
        self.assert_failure([assistant(), {**error(), "result": "rate_limit 429"}])

    def test_missing_data(self):
        self.assert_failure(None)

    def test_missing_output_even_with_file(self):
        self.assert_failure([error(429)], EXECUTION_FILE="")

    def test_unexpected_output_path(self):
        self.assert_failure([error(429)], EXECUTION_FILE=str(self.root / "unexpected.json"))

    def test_invalid_json_is_not_logged(self):
        self.execution.write_text("synthetic-private-text", encoding="utf-8")
        run = self.classify(None)
        self.assertNotEqual(0, run.returncode)
        self.assertNotIn("synthetic-private-text", run.stdout + run.stderr)
        self.assertFalse(self.output.exists())

    def test_missing_terminal_result(self):
        self.assert_failure([assistant(error="rate_limit")])

    def test_non_api_failure(self):
        self.assert_failure([error(429, subtype="error_during_execution")])

    def test_cancelled_action(self):
        self.assert_failure([error(429)], outcome="cancelled", conclusion="failure")

    def test_success_result_but_action_failed(self):
        self.assert_failure([result()], outcome="failure", conclusion="success")

    def test_action_reports_success_but_result_failed(self):
        self.assert_failure([error(429)], conclusion="success")

    def test_missing_structured_review(self):
        self.assert_failure([{**result(), "structured_output": None}], conclusion="success")

    def post(self, complete, returncode):
        review = result()
        review["structured_output"]["complete"] = complete
        self.execution.write_text(json.dumps([review]), encoding="utf-8")
        (self.root / "review-input").mkdir()
        (self.root / "review-input/pr.diff").write_text("", encoding="utf-8")
        setup = f"""
import json, subprocess
def fake_gh(args, **kwargs):
    assert args[:2] == ["gh", "api"]
    with open("posted.json", "w", encoding="utf-8") as f:
        json.dump(json.loads(kwargs["input"]), f)
    return subprocess.CompletedProcess(args, {returncode})
subprocess.run = fake_gh
"""
        run = self.run_step(setup + script("Post the review"),
                            SCOPE="full", NUMBER="1", HEAD="a" * 40, LAST="",
                            GITHUB_REPOSITORY="example/example")
        return run, json.loads((self.root / "posted.json").read_text())

    def test_successful_post_marks_reviewed(self):
        run, posted = self.post(True, 0)
        self.assertEqual(0, run.returncode, run.stderr)
        self.assertIn("<!-- claude-review head=" + "a" * 40 + " -->", posted["body"])

    def test_failed_post_is_hard_failure(self):
        run, _ = self.post(True, 1)
        self.assertNotEqual(0, run.returncode)
        self.assertIn("GitHub did not take the review", run.stderr)

    def test_incomplete_post_does_not_mark_reviewed(self):
        run, posted = self.post(False, 0)
        self.assertNotEqual(0, run.returncode)
        self.assertIn("This review is not complete", posted["body"])
        self.assertNotIn("claude-review head=", posted["body"])

    def test_existing_bot_draft_and_unchanged_head_filters(self):
        # Job if is preserved, and all quota handling stays inside the eligible
        # review job. An unchanged diff still skips installation and invocation.
        self.assertIn("github.event.pull_request.draft == false", WORKFLOW)
        self.assertIn("github.event.pull_request.user.login)", WORKFLOW)
        self.assertIn("scope=none", WORKFLOW)
        for name in ("Install Claude Code", "Classify Claude review outcome"):
            step = WORKFLOW.split(f"      - name: {name}\n", 1)[1].split("\n      - ", 1)[0]
            self.assertIn("if: steps.input.outputs.scope != 'none'", step)
        self.assertIn("if: steps.classify.outputs.post == 'true'", WORKFLOW)
        self.assertEqual(1, WORKFLOW.count("continue-on-error: true"))


if __name__ == "__main__":
    unittest.main()
