"""Exercise CI suite selection and its conservative diff fallback."""

import json
import unittest
from unittest.mock import patch

from ci_changes import changed_paths, suites


class SuiteSelectionTests(unittest.TestCase):
    def test_surface_changes(self):
        cases = {
            "backend/relay/app.py": (True, False, False, True),
            "backend/migrations/env.py": (True, False, False, True),
            "backend/tests/api/test_daemon_api.py": (True, False, False, False),
            "backend/uv.lock": (True, False, False, True),
            "web/src/App.tsx": (False, False, True, True),
            "packages/relay-core/src/index.ts": (True, True, True, True),
            "packages/relay-daemon/src/index.ts": (True, True, False, True),
            "packages/relay-daemon/tsconfig.json": (True, True, False, True),
            "packages/relay-daemon/tests/install.test.ts": (True, True, False, False),
            "packages/relay-supervisor/src/index.ts": (False, True, False, False),
            "tools/vendor/braces/index.js": (False, True, True, True),
            "tsconfig.options.json": (True, True, True, True),
            "dockerfile": (False, True, False, False),
            ".dockerignore": (False, True, False, False),
            "devbox/codex-config.toml": (False, True, False, False),
            "README.md": (False, False, False, False),
            "package-lock.json": (True, True, True, True),
            ".github/workflows/ci.yml": (True, True, True, True),
        }
        for path, expected in cases.items():
            with self.subTest(path=path):
                selected = suites([path])
                self.assertEqual(selected, dict(zip(("python", "typescript", "web", "concurrency"), expected)))

    @patch("ci_changes.subprocess.check_output")
    def test_daemon_release_only_skips_web_for_version_only_lock_changes(self, git):
        paths = b"package-lock.json\0packages/relay-daemon/package.json\0packages/relay-daemon/src/index.ts\0"
        event = {"pull_request": {"base": {"sha": "base"}, "head": {"sha": "head"}}}

        def lock(version, dependency):
            return json.dumps({"packages": {
                "packages/relay-daemon": {"version": version},
                "node_modules/example": {"version": dependency},
            }}).encode()

        for after, web in [(lock("2", "1"), False), (lock("2", "2"), True), (b"invalid", True)]:
            with self.subTest(after=after):
                git.side_effect = [paths, b"ancestor\n", lock("1", "1"), after]
                selected = suites(changed_paths("pull_request", event))
                self.assertEqual(selected, {"python": True, "typescript": True, "web": web, "concurrency": True})

    def test_unknown_diff_runs_all_suites(self):
        self.assertTrue(all(suites(None).values()))
        self.assertIsNone(changed_paths("workflow_dispatch", {}))
        self.assertIsNone(changed_paths("push", {"before": "0" * 40}))

    @patch("ci_changes.subprocess.check_output")
    def test_diff_failure_runs_all_suites(self, check_output):
        import subprocess

        check_output.side_effect = subprocess.CalledProcessError(1, "git")
        self.assertTrue(all(suites(changed_paths("push", {"before": "abc", "after": "def"})).values()))

    @patch("ci_changes.subprocess.check_output", return_value=b"web/src/App.tsx\0backend/relay/app.py\0")
    def test_pull_request_uses_complete_diff(self, check_output):
        paths = changed_paths("pull_request", {"pull_request": {"base": {"sha": "abc"}, "head": {"sha": "def"}}})
        self.assertEqual(paths, ["web/src/App.tsx", "backend/relay/app.py"])
        check_output.assert_called_once_with(["git", "diff", "--name-only", "--no-renames", "-z", "abc...def"])
        self.assertEqual(suites(paths), {"python": True, "typescript": False, "web": True, "concurrency": True})


if __name__ == "__main__":
    unittest.main()
