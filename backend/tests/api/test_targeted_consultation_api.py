import pytest

import test_project_execution_policy as project_api
from test_project_routes import _agent, _login_alice
from test_project_work_delegation import finish, start_work

from relay.collaboration.work import QUESTION_COUNT, QUESTION_LOG


@pytest.fixture
def project_context(monkeypatch, tmp_path):
    return project_api.project_context.__wrapped__(monkeypatch, tmp_path)


def ask_member(target_id: str, text: str = "Which contract applies?", *, status: str = "continue"):
    return {
        "status": status,
        "messages": [{"kind": "question", "toAgentId": target_id, "text": text}],
    }


def _started_event(command):
    return {
        "type": "run.executing",
        "commandId": command["id"],
        "leaseId": command["leaseId"],
        "runId": command["runId"],
        "sessionId": command["sessionId"],
        "agent": command["agent"],
    }


def _request_state(app):
    return app.state.registry.daemon_store.list_active_run_requests()[0]["state"]


def test_project_targeted_consultation_correlates_answer_and_resumes_asker(project_context):
    app, client, node, project, lead, worker = project_context
    client.post("/api/v1/auth/login", json={"username": "admin", "password": "kestrel-vault-7719"})
    outsider = _agent(client, app, node, "Outside", "codex")
    _login_alice(client)
    task, first = start_work(project_context, "manual")
    assert outsider["id"] not in {item["agentId"] for item in first["state"]["delegation_candidates"]}
    app.state.registry.handle_event(node["id"], _started_event(first), f"token_{node['id']}")

    finish(app, node, first, ask_member(worker["id"], "Should empty input return 400?", status="blocked"))
    [child] = app.state.registry.take_commands(node["id"], f"token_{node['id']}")
    assert child["logicalAgentId"] == worker["id"]
    assert child["sessionId"] == first["sessionId"]
    assert child["phase"] == "discussion"
    assert child["state"]["work_kind"] == "discussion"
    assert not child["state"].get("delegation_candidates")
    state_before_answer = _request_state(app)
    qid = state_before_answer["_relay_question_id"]
    assert f"[questionId: {qid}]" in child["state"]["work_question"]
    assert state_before_answer[QUESTION_LOG][0]["status"] == "open"
    assert state_before_answer[QUESTION_COUNT] == 1

    app.state.registry.handle_event(node["id"], _started_event(child), f"token_{node['id']}")
    thread_url = f"/api/v1/threads/{first['sessionId']}?view=workflow"
    [transfer] = client.get(thread_url).json()["taskTransfers"]
    assert transfer["kind"] == "consult"
    assert transfer["questionId"] == qid
    assert transfer["answerStatus"] == "open"
    assert (transfer["from"], transfer["to"], transfer["stage"]) == (lead["id"], worker["id"], "assigned")

    finish(app, node, child, {
        "status": "done",
        "evidence": ["Checked route validator"],
        "messages": [{"kind": "answer", "inReplyTo": qid, "text": "Yes, return 400."}],
    })
    [resumed] = app.state.registry.take_commands(node["id"], f"token_{node['id']}")
    assert resumed["logicalAgentId"] == lead["id"]
    assert "work_question" not in resumed["state"]
    assert qid in resumed["state"]["consultation_return"]
    assert "Yes, return 400." in resumed["state"]["consultation_return"]
    answers = [m for m in resumed["state"]["work_messages"] if m.get("kind") == "answer"]
    assert len(answers) == 1
    assert answers[0]["inReplyTo"] == qid
    assert answers[0]["toWorkItemId"] == first["assignmentId"]

    log_entry = _request_state(app)[QUESTION_LOG][0]
    assert log_entry["status"] == "answered"
    assert log_entry["answerRunId"] == child["runId"]
    assert log_entry["answeredByAgentId"] == worker["id"]

    session = app.state.session_store.get_session(first["sessionId"])
    assert session["agentRuns"][1]["consultation"] is True
    assert session["agentRuns"][1]["questionId"] == qid
    assert any(r.get("source") == "direct_consultation" for r in session["collaborationRounds"])

    app.state.registry.handle_event(node["id"], _started_event(resumed), f"token_{node['id']}")
    finish(app, node, resumed, {"status": "done", "evidence": ["Updated validator and tests passed"]})
    assert app.state.task_store.get_task(task["id"])["status"] == "done"
    [done_transfer] = client.get(thread_url).json()["taskTransfers"]
    assert done_transfer["kind"] == "consult"
    assert done_transfer["stage"] == "reported_done"
    assert done_transfer["answerStatus"] == "answered"
    assert done_transfer["answer"] == "Yes, return 400."


@pytest.mark.parametrize("target_kind", ["outsider", "self", "no_members"])
def test_unauthorized_or_unavailable_consultation_refuses_without_dispatching(project_context, target_kind):
    app, client, node, project, lead, worker = project_context
    client.post("/api/v1/auth/login", json={"username": "admin", "password": "kestrel-vault-7719"})
    outsider = _agent(client, app, node, "Outside", "codex")
    _login_alice(client)
    if target_kind == "no_members":
        updated = client.patch(f"/api/v1/projects/{project['id']}", json={
            "expectedVersion": project["version"],
            "members": [member for member in project["members"] if member["agentId"] == lead["id"]],
        })
        assert updated.status_code == 200, updated.text
    task, first = start_work(project_context, "manual")
    target_id = lead["id"] if target_kind == "self" else outsider["id"]
    if target_kind == "no_members":
        assert first["state"]["delegation_candidates"] == []
        target_id = worker["id"]

    app.state.registry.handle_event(node["id"], _started_event(first), f"token_{node['id']}")
    finish(app, node, first, ask_member(target_id, "Help?"))
    [resumed] = app.state.registry.take_commands(node["id"], f"token_{node['id']}")
    app.state.registry.handle_event(node["id"], _started_event(resumed), f"token_{node['id']}")
    assert resumed["logicalAgentId"] == lead["id"]
    assert "refused" in resumed["state"]["consultation_return"].lower()
    assert _request_state(app)[QUESTION_LOG][0]["status"] == "refused"
    session = app.state.session_store.get_session(first["sessionId"])
    assert [run["logicalAgentId"] for run in session["agentRuns"]] == [lead["id"], lead["id"]]

    # A second refusal ends cleanly instead of looping infinitely.
    finish(app, node, resumed, ask_member(target_id, "Ask again?"))
    assert not app.state.registry.take_commands(node["id"], f"token_{node['id']}")
    assert app.state.registry.daemon_store.list_active_run_requests() == []
    assert app.state.task_store.get_task(task["id"])["status"] == "waiting_for_human"


def test_consultation_limit_escalates_on_third_question(project_context):
    app, client, node, project, lead, worker = project_context
    task, first = start_work(project_context, "manual")

    current = first
    for attempt in (1, 2):
        app.state.registry.handle_event(node["id"], _started_event(current), f"token_{node['id']}")
        finish(app, node, current, ask_member(worker["id"], f"Question {attempt}?"))
        [child] = app.state.registry.take_commands(node["id"], f"token_{node['id']}")
        app.state.registry.handle_event(node["id"], _started_event(child), f"token_{node['id']}")
        qid = _request_state(app)["_relay_question_id"]
        finish(app, node, child, {
            "status": "done",
            "evidence": ["Checked"],
            "messages": [{"kind": "answer", "inReplyTo": qid, "text": f"Answer {attempt}"}],
        })
        [current] = app.state.registry.take_commands(node["id"], f"token_{node['id']}")
        assert current["logicalAgentId"] == lead["id"]

    # Third consultation must not dispatch the target and must stop cleanly.
    app.state.registry.handle_event(node["id"], _started_event(current), f"token_{node['id']}")
    finish(app, node, current, ask_member(worker["id"], "Question 3?"))
    assert not app.state.registry.take_commands(node["id"], f"token_{node['id']}")
    assert app.state.registry.daemon_store.list_active_run_requests() == []
    assert app.state.task_store.get_task(task["id"])["status"] == "waiting_for_human"
    session = app.state.session_store.get_session(first["sessionId"])
    assert sum(1 for run in session["agentRuns"] if run.get("consultation")) == 2
    assert "Consultation limit reached" in session["finalOutcome"]


@pytest.mark.parametrize("child_outcome", ["failed", "missing_answer", "mismatched_reply"])
def test_consultation_failure_or_uncorrelated_answer_resumes_asker(project_context, child_outcome):
    app, client, node, project, lead, worker = project_context
    task, first = start_work(project_context, "manual")

    finish(app, node, first, ask_member(worker["id"], "Need contract details"))
    [child] = app.state.registry.take_commands(node["id"], f"token_{node['id']}")
    qid = _request_state(app)["_relay_question_id"]

    if child_outcome == "failed":
        app.state.registry.handle_event(node["id"], {
            "type": "run.failed",
            "commandId": child["id"],
            "runId": child["runId"],
            "sessionId": child["sessionId"],
            "agent": child["agent"],
            "error": "Consulted runtime crashed",
            "exitCode": 1,
        }, f"token_{node['id']}")
    elif child_outcome == "missing_answer":
        finish(app, node, child, {"status": "done", "evidence": ["Looked briefly"], "note": "No answer included"})
    else:
        finish(app, node, child, {
            "status": "done",
            "evidence": ["Looked"],
            "messages": [{"kind": "answer", "inReplyTo": "q_wrong", "text": "Stale reply"}],
        })

    [resumed] = app.state.registry.take_commands(node["id"], f"token_{node['id']}")
    assert resumed["logicalAgentId"] == lead["id"]
    assert "work_question" not in resumed["state"]
    expected_status = "failed" if child_outcome == "failed" else "missing_answer"
    assert expected_status in resumed["state"]["consultation_return"]
    assert qid in resumed["state"]["consultation_return"]
    assert _request_state(app)[QUESTION_LOG][0]["status"] == expected_status

    finish(app, node, resumed, {"status": "done", "evidence": ["Resolved locally"]})
    assert app.state.task_store.get_task(task["id"])["status"] == "done"


def test_member_removed_between_consultation_admission_and_publication_resumes_asker(project_context):
    app, client, node, project, lead, worker = project_context
    task, first = start_work(project_context, "manual")
    original = app.state.registry.logical_assignment_validator
    removed = False

    def remove_after_admission(assignment):
        nonlocal removed
        original(assignment)
        if assignment.get("consultation") and not removed:
            removed = True
            app.state.project_store.update_project(project["id"], {
                "members": [member for member in project["members"] if member["agentId"] != worker["id"]],
            }, expected_version=project["version"])

    app.state.registry.logical_assignment_validator = remove_after_admission
    finish(app, node, first, ask_member(worker["id"], "Confirm schema"))
    [resumed] = app.state.registry.take_commands(node["id"], f"token_{node['id']}")
    assert resumed["logicalAgentId"] == lead["id"]
    assert "work_question" not in resumed["state"]
    assert "project_agent_not_member" in resumed["state"]["consultation_return"]
    assert _request_state(app)[QUESTION_LOG][0]["status"] == "failed"
    finish(app, node, resumed, {"status": "done", "evidence": ["Proceeded without removed member"]})
    assert app.state.task_store.get_task(task["id"])["status"] == "done"
