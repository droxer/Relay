"""Exercise independent review with a running worker and a real loopback daemon."""
import pytest

from daemon_e2e import DaemonE2E, eventually
from test_task_supervision import due


@pytest.mark.integration
def test_running_execution_review(tmp_path, monkeypatch):
    h = DaemonE2E(tmp_path, monkeypatch, scheduler=True, daemon_options={
        "maxConcurrentRuns": 2, "runtimeLimits": {"codex": 2}, "commandPollWaitMs": 100,
    })
    try:
        h.setup()
        response = h.client.put(f"/api/v1/projects/{h.project['id']}/manager", json={
            "expectedVersion": h.project["version"],
            "agent": {"displayName": "Atlas", "executorKind": "codex", "defaultRole": "planner"},
        })
        assert response.is_success, response.text
        hold = tmp_path / "execution-review"
        hold.touch()
        key, sid = h.start_task()
        run = eventually(lambda: next((t for t in h.traces() if t["kind"] == "launch" and t["sessionId"] == sid), None))
        eventually(lambda: "billing page" in h.ctx.session_store.review_output_tail(sid, run["runId"], max_chars=16384))
        eventually(lambda: h.ctx.execution_lifecycle.status(h.ctx.session_store.get_session_header(sid))["phase"] == "running")
        due(h.ctx)
        eventually(lambda: any(a.get("reviewVerdict") == "scope_drift" for a in h.ctx.task_store.get_task(key)["activity"]))
        task = h.ctx.task_store.get_task(key)
        assert task["status"] == "running" and task["assignedAgentId"] == h.agent["id"]
        assert [event["guidance"] for event in task["events"] if event.get("guidance")] == ["scope_drift"]
        hold.unlink()
        h.settled(sid, 1)
    finally:
        h.close()
