import json
import re
from pathlib import Path

from relay.core import discussion


def test_web_discussion_contract_matches_conductor():
    source = (Path(__file__).resolve().parents[3] / "web/src/lib/discussion.ts").read_text()
    for name in ("OPEN_LIMIT", "INDEPENDENT_LIMIT", "MAX_ROUNDS", "OPEN_ROUNDS", "RUNTIMES"):
        declaration = re.search(rf"export const {name} = (.*);", source)
        assert declaration, name
        assert json.loads(declaration[1]) == (list(discussion.RUNTIMES) if name == "RUNTIMES" else getattr(discussion, name))
