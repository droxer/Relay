"""Exercise the HTTP server and built daemon with deterministic CLI output."""
import os
import subprocess

import pytest

from daemon_e2e import ROOT, DaemonE2E
from relay.core.computer_identity import computer_id
from user_ids import user_id


@pytest.mark.integration
@pytest.mark.parametrize(("first", "second"), [("codex", "codex"), ("opencode", "antigravity")])
def test_group_discussion_daemon(tmp_path, monkeypatch, first, second):
    browser = os.environ.get("RELAY_DELIBERATION_BROWSER") == "1"
    if browser:
        monkeypatch.setenv("RELAY_WEB_UI_DIST_DIR", str(ROOT / "web/out"))
    h = DaemonE2E(tmp_path, monkeypatch, executor_kind=first, scheduler=True, daemon_options={"maxConcurrentRuns": 2, "runtimeLimits": {"codex": 2}})
    try:
        h.setup(create_project=False)
        h.post("/auth/logout", {}, 200)
        h.post("/auth/login", {"username": "admin", "password": "e2e-test-password-123"}, 200)
        other = h.post("/admin/agents", {
            "supervisorUserId": user_id("alice"), "displayName": "Second Agent",
            "executorKind": second, "defaultRole": "planner",
            "computerId": computer_id(h.ctx.registry.get(h.node_id)),
        }, 201)["agent"]
        h.post("/auth/logout", {}, 200)
        h.post("/auth/login", {"username": "alice", "password": "userpass"}, 200)
        for status in ("chat", "interrupt", "open", "consensus", "decided", "unresolved"):
            thread = h.post("/threads", {"taskGoal": "New conversation", "daemonNodeId": h.node_id,
                            "assignments": [{"agent": first, "agentId": h.agent["id"]}]}, 201)["id"]
            if status in ("chat", "interrupt") and not browser:
                if status == "interrupt":
                    continue
                h.post(f"/threads/{thread}/messages", {"text": "@E2E Agent @Second Agent chat"}, 202)
            elif status in ("chat", "interrupt"):
                subprocess.run(["node", str(ROOT / "web/e2e/deliberation-browser.mjs"), h.url, thread, status],
                               cwd=ROOT, check=True, timeout=60)
            else:
                h.post(f"/threads/{thread}/messages", {
                    "text": status, "intent": "discuss", "addressAgentIds": [h.agent["id"], other["id"]],
                    "deliberation": {"arbiterAgentId": other["id"], "maxRounds": 2,
                                     **({"mode": "open"} if status == "open" else {})},
                }, 202)
            if status in ("chat", "interrupt"):
                summarized = browser and status == "chat"
                # 14 messages up to the limit, one summary and a three-message continuation.
                session = h.settled(thread, 18 if summarized else 3)
                markers = [event["kind"] for event in h.traces() if event.get("sessionId") == thread
                           and event["kind"] in ("chat-start", "chat-end")]
                assert markers[:4] == ["chat-start", "chat-end"] * 2
                expected_rounds = 3 if summarized else 2 if status == "interrupt" else 1
                assert len(session["collaborationRounds"]) == expected_rounds
                continue
            session = h.settled(thread, {"open": 5, "unresolved": 6}.get(status, 3))
            if status == "open":
                markers = [event["kind"] for event in h.traces() if event["kind"] in ("opening-start", "opening-end")]
                assert markers == ["opening-start", "opening-end"] * 2
            assert "more reliable" in session["finalOutcome"]
            assert ("B costs less" in session["finalOutcome"]) == (status != "consensus")
            assert bool(session.get("inputQuestion")) == (status == "unresolved")
    finally:
        h.close()
