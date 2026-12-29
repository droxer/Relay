import pytest

from relay.collaboration.models import COLLABORATION_MANIFEST_STATE_KEY
from relay.collaboration.work import WORK_PROTOCOL
from relay.daemon_registry.dispatch.run_state import _work_protocol_state


@pytest.mark.parametrize(("capabilities", "visible"), [
    ([], set()),
    (["automation-report"], {"claude"}),
    (["automation-report", "extended-discussion"], {"claude", "opencode", "antigravity"}),
])
def test_bot_only_sees_peers_that_can_answer_without_tools(capabilities, visible):
    runtimes = {"claude", "grok", "opencode", "antigravity"}
    manifest = {
        "projectSnapshot": {"botAgentId": "bot"},
        "delegationCandidates": [{"agentId": f"peer-{name}", "executorKind": name} for name in sorted(runtimes)],
    }
    state = _work_protocol_state(
        {"work_item_id": "ask", "project_brief": "Project"},
        {"capabilities": ["work-results", *capabilities]},
        {WORK_PROTOCOL: True, COLLABORATION_MANIFEST_STATE_KEY: manifest},
        [{"agentId": "bot", "assignmentId": "ask"}], 0,
    )
    assert {name for name in runtimes if f"peer-{name}" in state["project_brief"]} == visible
    assert "delegation_candidates" not in state
