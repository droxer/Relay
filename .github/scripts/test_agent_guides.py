"""Keep the agent entry point small and every guide reachable."""

import re
import unittest
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parents[2]
INDEX = ROOT / "AGENTS.md"
GUIDES = set((ROOT / "docs/agents").rglob("*.md"))
DESIGN_GUIDES = {ROOT / "UI-DESIGN.md", ROOT / "TECHNICAL-DESIGN.md"}
NAVIGATION = ROOT / "docs/code-navigation.md"


def local_links(page: Path) -> set[Path]:
    targets = set()
    for link in re.findall(r"\]\(([^)]+)\)", page.read_text(encoding="utf-8")):
        url = urlsplit(link)
        if url.path and not url.scheme and not url.netloc:
            targets.add((page.parent / unquote(url.path)).resolve())
    return targets


class AgentGuideTests(unittest.TestCase):
    def test_entry_budget(self):
        content = INDEX.read_bytes()
        self.assertLessEqual(len(content.splitlines()), 150)
        self.assertLessEqual(len(content), 10 * 1024)

    def test_all_guides_are_routed(self):
        self.assertIn(INDEX, local_links(NAVIGATION))
        missing = (GUIDES | DESIGN_GUIDES) - local_links(INDEX)
        self.assertEqual(missing, set(), "Add missing routes to AGENTS.md")

    def test_local_link_targets_exist(self):
        for page in GUIDES | DESIGN_GUIDES | {INDEX, NAVIGATION}:
            for target in local_links(page):
                with self.subTest(page=page.relative_to(ROOT), target=target):
                    self.assertTrue(target.is_relative_to(ROOT) and target.exists())
