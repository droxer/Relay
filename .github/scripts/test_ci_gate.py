import unittest

from ci_changes import suites
from ci_gate import failures


def results(paths, *passed):
    jobs = {
        job: {"result": "success" if job in ("changes", "lint", "audit", *passed) else "skipped"}
        for job in ("changes", "lint", "audit", "devbox", "typescript-tests", "python-tests", "web-build",
                    "web-usability", "web-performance", "web-recovery", "concurrency-e2e")
    }
    jobs["changes"]["outputs"] = {k: str(v).lower() for k, v in suites(paths).items()}
    return jobs


class GateTests(unittest.TestCase):
    def test_valid_skips(self):
        for jobs in (
            results(["README.md"]),
            results(["backend/relay/app.py"], "python-tests", "web-build", "concurrency-e2e"),
            results(["web/src/App.tsx"], "typescript-tests", "web-build", "web-performance",
                    "web-usability", "web-recovery", "concurrency-e2e"),
        ):
            self.assertEqual(failures(jobs, "pull_request"), [])

    def test_devbox_requires_runtime_checks(self):
        jobs = results(["dockerfile"], "typescript-tests")
        self.assertEqual(failures(jobs, "pull_request"), ["devbox: skipped"])
        jobs["devbox"]["result"] = "success"
        self.assertEqual(failures(jobs, "pull_request"), [])

    def test_web_changes_require_recovery_before_merge(self):
        jobs = results(["web/public/sw.js"], "typescript-tests", "web-build",
                       "web-performance", "web-usability", "concurrency-e2e")
        self.assertEqual(failures(jobs, "pull_request"), ["web-recovery: skipped"])

    def test_fails_closed(self):
        for status in ("failure", "cancelled", "skipped", None):
            jobs = results(["backend/tests/test_api.py"])
            jobs["python-tests"]["result"] = status
            self.assertTrue(failures(jobs, "push"))
        jobs = results(["README.md"])
        del jobs["audit"]
        self.assertTrue(failures(jobs, "push"))
        jobs = results(["README.md"])
        jobs["changes"]["outputs"] = {}
        self.assertTrue(failures(jobs, "pull_request"))

    def test_full_runs(self):
        for event in ("schedule", "workflow_dispatch"):
            jobs = results(None)
            for job in jobs.values():
                job["result"] = "success"
            self.assertEqual(failures(jobs, event), [])
            jobs["web-recovery"]["result"] = "skipped"
            self.assertTrue(failures(jobs, event))
            self.assertTrue(failures(results(["README.md"]), event))
