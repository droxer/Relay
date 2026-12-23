"""Exercise the HTTP server and built daemon with deterministic CLI output."""
import os
import subprocess

import pytest

from daemon_e2e import ROOT, DaemonE2E
from relay.core.computer_identity import computer_id
from user_ids import user_id


@pytest.mark.integration
def test_independent_discussion_daemon(tmp_path, monkeypatch):
    browser = os.environ.get("RELAY_DELIBERATION_BROWSER") == "1"
    if browser:
        monkeypatch.setenv("RELAY_WEB_UI_DIST_DIR", str(ROOT / "web/out"))
    h = DaemonE2E(tmp_path, monkeypatch)
    try:
        h.setup(create_project=False)
        h.post("/auth/logout", {}, 200)
        h.post("/auth/login", {"username": "admin", "password": "e2e-test-password-123"}, 200)
        other = h.post("/admin/agents", {
            "supervisorUserId": user_id("alice"), "displayName": "Second Agent",
            "executorKind": "codex", "defaultRole": "planner",
            "computerId": computer_id(h.ctx.registry.get(h.node_id)),
        }, 201)["agent"]
        h.post("/auth/logout", {}, 200)
        h.post("/auth/login", {"username": "alice", "password": "userpass"}, 200)
        for status in ("consensus", "decided", "unresolved"):
            thread = h.post("/threads", {"taskGoal": "New conversation", "daemonNodeId": h.node_id,
                            "assignments": [{"agent": "codex", "agentId": h.agent["id"]}]}, 201)["id"]
            if browser:
                subprocess.run(["node", str(ROOT / "web/e2e/deliberation-browser.mjs"), h.url, thread, status],
                               cwd=ROOT, check=True, timeout=60)
            else:
                h.post(f"/threads/{thread}/messages", {
                    "text": status, "intent": "discuss", "addressAgentIds": [h.agent["id"], other["id"]],
                    "deliberation": {"arbiterAgentId": other["id"], "maxRounds": 2},
                }, 202)
            session = h.settled(thread, 6 if status == "unresolved" else 3)
            assert "more reliable" in session["finalOutcome"]
            assert ("B costs less" in session["finalOutcome"]) == (status != "consensus")
            assert bool(session.get("inputQuestion")) == (status == "unresolved")
    finally:
        h.close()
