import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]


class WorkerLimitTests(unittest.TestCase):
    def test_node_test_commands_limit_file_parallelism(self):
        for name in ("package.json", "Makefile", ".github/workflows/ci.yml"):
            for line in (ROOT / name).read_text().splitlines():
                if "node --test " in line:
                    with self.subTest(command=line):
                        self.assertRegex(line, r"node --test --test-concurrency=[12] ")

    def test_runner_defaults(self):
        self.assertIn('-n 2 --dist loadfile', (ROOT / "backend/pyproject.toml").read_text())
        self.assertIn("maxWorkers: 2,", (ROOT / "web/vitest.config.ts").read_text())
        for config in (ROOT / "web").glob("playwright*.config.ts"):
            with self.subTest(config=config.name):
                source = config.read_text()
                if "...recovery," in source and "workers:" not in source:
                    continue
                self.assertRegex(source, r"workers: [12],")
