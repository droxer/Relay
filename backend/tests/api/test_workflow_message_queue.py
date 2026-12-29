"""Manual messages wait for the whole Workflow, including its owner decisions."""
import asyncio

from relay.collaboration.thread_queue.dispatcher import ThreadQueueDispatcher
from test_task_workflows import start_task, take, task_workflow
from test_team_workflows import workflow_world
from test_workflow_progression import decision, finish


def enqueue(client, path, payload):
    response = client.post(f"{path}/queue", json={
        "action": "enqueue", "id": "q_review", "text": "Review the release",
        "addressAgentIds": [payload["leadAgentId"]],
    })
    assert response.status_code == 200, response.text


def test_workflow_messages_wait_through_retry_and_approval_then_dispatch_once(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        task, _ = task_workflow(client, project, payload)
        sid = start_task(client, task)["id"]
        path = f"/api/v1/threads/{sid}"
        registry = app.state.registry
        dispatcher = ThreadQueueDispatcher(app.state.context)
        first, = take(registry, node)
        enqueue(client, path, payload)
        asyncio.run(dispatcher.dispatch(sid))
        assert client.post(f"{path}/queue", json={"action": "steer", "id": "q_review"}).status_code == 409
        finish(registry, node, first, {})
        blocked = client.get(path).json()
        assert blocked["workflowRuns"][-1]["status"] == "blocked"
        asyncio.run(dispatcher.dispatch(sid))
        assert not client.get(f"{path}/queue").json()["paused"]
        assert take(registry, node) == []
        retry = client.post(f"{path}/workflow-decisions", json=decision(blocked, "retry"))
        assert retry.status_code == 200, retry.text
        retried, = take(registry, node)
        finish(registry, node, retried, {"Design": "design.md"})
        parked = client.get(path).json()
        assert parked["workflowRuns"][-1]["status"] == "awaiting_approval"
        asyncio.run(dispatcher.dispatch(sid))
        queue = client.get(f"{path}/queue").json()
        assert not queue["paused"] and queue["messages"][0]["id"] == "q_review"
        assert take(registry, node) == []

        approved = client.post(f"{path}/workflow-decisions", json=decision(parked, "approve"))
        assert approved.status_code == 200, approved.text
        last, = take(registry, node)
        finish(registry, node, last, {"URL": "release.html"})
        asyncio.run(dispatcher.tick())
        asyncio.run(dispatcher.tick())
        assert client.get(f"{path}/queue").json()["messages"] == []
        follow_up, = take(registry, node)
        assert follow_up["sessionId"] == sid
        assert follow_up["type"] == "run.start"
        events = app.state.session_store.get_session(sid)["events"]
        messages = [event["text"] for event in events if event["type"] == "user.message"]
        assert messages.count("Review the release") == 1


def test_only_accepted_workflow_cancel_pauses_queued_messages(monkeypatch):
    with workflow_world(monkeypatch) as (app, client, node, _, project, payload):
        task, _ = task_workflow(client, project, payload)
        session = start_task(client, task)
        path = f"/api/v1/threads/{session['id']}"
        first, = take(app.state.registry, node)
        finish(app.state.registry, node, first, {"Design": "design.md"})
        enqueue(client, path, payload)
        stale = client.post(f"{path}/workflow-decisions", json=decision(session, "cancel"))
        assert stale.status_code == 409
        assert not client.get(f"{path}/queue").json()["paused"]
        cancel = decision(client.get(path).json(), "cancel")
        response = client.post(f"{path}/workflow-decisions", json=cancel)
        assert response.status_code == 200, response.text
        assert response.json()["messageQueue"]["paused"]
        asyncio.run(ThreadQueueDispatcher(app.state.context).tick())
        assert client.get(f"{path}/queue").json()["messages"][0]["id"] == "q_review"
        assert take(app.state.registry, node) == []
