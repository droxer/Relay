"""Cross-language regression coverage; build the daemon packages before running."""
import json
import os
import subprocess
from uuid import uuid4

import pytest

from daemon_e2e import DaemonE2E, eventually
from daemon_e2e import ROOT
from relay.daemon_registry.records import CommandEventMismatchError


@pytest.fixture
def real_daemon(tmp_path, monkeypatch):
    harness = DaemonE2E(tmp_path, monkeypatch)
    try:
        harness.setup()
        yield harness
    finally:
        harness.close()


@pytest.mark.integration
def test_task_and_thread_output_follow_the_users_language(tmp_path, monkeypatch):
    title = "Release checks"
    description = "列出两项发布检查"
    task = {"input": f"{title}\n\n{description}", "progress": "先检查构建结果。", "reply": "请检查构建结果和部署日志。"}
    first = {"input": "请解释为什么天空是蓝色的。", "progress": "从光的散射讲起。", "reply": "空气分子更容易散射蓝光。"}
    followup = {"input": "Et pourquoi le coucher du soleil est-il rouge ?",
                "progress": "Vérifier la distance parcourue par la lumière.",
                "reply": "Au coucher du soleil, la lumière traverse davantage d’atmosphère."}
    override = {"input": "Please give a short answer in Japanese.",
                "progress": "日本語で要点をまとめる。", "reply": "青い光は遠くまで届きにくくなります。"}
    (tmp_path / "language-cases.json").write_text(json.dumps([task, first, followup, override]), encoding="utf8")
    browser = os.environ.get("RELAY_OUTPUT_LANGUAGE_BROWSER") == "1"
    if browser:
        web = ROOT / "web/out"
        assert (web / "index.html").is_file(), "Build the web export before running the browser check."
        monkeypatch.setenv("RELAY_WEB_UI_DIST_DIR", str(web))
    h = DaemonE2E(tmp_path, monkeypatch)
    try:
        h.setup()
        record = h.post("/tasks", {"title": title, "description": description,
                       "projectId": h.project["id"], "assignedAgentId": h.agent["id"],
                       "acceptancePolicy": "automatic"}, 201)
        task_thread = h.post(f"/tasks/{record['id']}/runs", {}, 202)["session"]["id"]

        def assert_output(run, expected):
            log = run["agentLog"]
            items = [json.loads(line)["item"] for line in log.splitlines() if line.startswith('{"type":"item.completed"')]
            assert [(item["type"], item["text"]) for item in items] == [
                ("reasoning", "Checking the approach in the original runtime language."),
                ("agent_message", expected["progress"]),
                ("agent_message", expected["reply"]),
            ]

        assert_output(h.settled(task_thread, 1)["agentRuns"][0], task)
        thread = h.post("/threads", {"taskGoal": "New conversation", "daemonNodeId": h.node_id,
                        "assignments": [{"agent": "codex", "agentId": h.agent["id"]}]}, 201)["id"]
        turns = [first, followup, override]
        if browser:
            subprocess.run(["node", str(ROOT / "web/e2e/output-language-browser.mjs"), h.url, task_thread, thread,
                            json.dumps(task), json.dumps(turns)], cwd=ROOT, check=True, timeout=75)
            session = h.settled(thread, len(turns))
            for run, turn in zip(session["agentRuns"], turns, strict=True):
                assert_output(run, turn)
        else:
            for index, turn in enumerate(turns, start=1):
                h.post(f"/threads/{thread}/messages", {"text": turn["input"],
                       "addressAgentId": h.agent["id"], "intent": "discuss"}, 202)
                assert_output(h.settled(thread, index)["agentRuns"][-1], turn)
    finally:
        h.close()


@pytest.mark.integration
def test_blocked_task_question_and_choices_follow_the_users_language(real_daemon):
    h = real_daemon
    title = "Release scope"
    description = "发布前请先问我要部署到哪个环境。"
    expected = {
        "input": f"{title}\n\n{description}",
        "progress": "需要先确认发布范围。",
        "reply": "请确认这次发布的目标环境。",
        "question": "要部署到哪个环境？",
        "options": ["仅部署到预发布环境", "同时部署到预发布和生产环境"],
    }
    (h.root / "language-cases.json").write_text(json.dumps([expected]), encoding="utf8")
    task = h.post("/tasks", {"title": title, "description": description, "projectId": h.project["id"],
                            "assignedAgentId": h.agent["id"], "acceptancePolicy": "automatic"}, 201)
    thread = h.post(f"/tasks/{task['id']}/runs", {}, 202)["session"]["id"]
    session = h.settled(thread, 1)
    assert session["inputQuestion"] == expected["question"]
    assert session["inputOptions"] == expected["options"]
    waiting = h.client.get(f"/api/v1/tasks/{task['id']}").json()["awaiting"]
    assert waiting["kind"] == "question"
    assert waiting["text"] == expected["question"]
    assert waiting["options"] == expected["options"]


@pytest.mark.integration
def test_real_daemon_codex_reply_is_carried_into_followup_context(real_daemon):
    h = real_daemon
    _, session_id = h.start_task()
    completed = h.settled(session_id, 1)
    [first] = [item for item in h.traces() if item["kind"] == "launch"]
    reply = f"E2E reply 7 for {first['runId']}"
    assert reply in completed["agentRuns"][0]["agentLog"]
    h.follow_up(session_id)
    h.settled(session_id, 2)
    second = [item for item in h.traces() if item["kind"] == "launch"][1]
    assert reply in second["priorConversation"]
    assert "<no output>" not in second["priorConversation"]


@pytest.mark.integration
def test_completed_task_thread_accepts_followups_and_report_replays(real_daemon):
    h = real_daemon
    task_id, session_id = h.start_task()
    h.settled(session_id, 1)
    for index in range(20):
        h.fault("ack-loss" if index % 2 else "duplicate")
        # Exercise staging independently of how much context the project contributes.
        detail = " Review the release notes." * 400 if index == 19 else ""
        h.follow_up(session_id, f"Follow up {index}{detail}")
        h.settled(session_id, index + 2)
        assert h.client.get(f"/api/v1/tasks/{task_id}").json()["status"] == "done"
    traces = h.traces()
    launches = [item for item in traces if item["kind"] == "launch"]
    assert len(launches) == 21
    assert any(launch["promptStaged"] for launch in launches)
    assert len([item for item in traces if item["kind"] == "ack-loss"]) == 10
    assert len([item for item in traces if item["kind"] == "duplicate"]) == 10
    events = h.ctx.session_store.get_session(session_id)["events"]
    text = json.dumps([item for item in events if item["type"] in {"agent.output", "agent.output.batch"}])
    for launch in launches:
        for index in range(8):
            assert text.count(f"E2E reply {index} for {launch['runId']}") == 1


@pytest.mark.integration
@pytest.mark.parametrize("failure", [ValueError, TypeError, KeyError])
def test_processing_fault_rolls_back_then_real_daemon_replays(real_daemon, monkeypatch, failure):
    h = real_daemon
    original = h.ctx.registry.handle_durable_report
    injected = []

    def fail_after_write(node_id, event, *args):
        original(node_id, event, *args)
        if not injected and event["type"] in {"run.output", "run.output.batch"}:
            injected.append(event)
            raise failure("Injected after SQL write; must rollback and retry")

    monkeypatch.setattr(h.ctx.registry, "handle_durable_report", fail_after_write)
    task_id, session_id = h.start_task()
    h.settled(session_id, 1)
    assert injected
    assert any(receipt["status"] == 500 for trace in h.traces() for receipt in trace.get("receipts", []))
    assert h.client.get(f"/api/v1/tasks/{task_id}").json()["status"] == "done"
    h.follow_up(session_id)
    h.settled(session_id, 2)
    events = h.ctx.session_store.get_session(session_id)["events"]
    text = json.dumps([item for item in events if item["type"] in {"agent.output", "agent.output.batch"}])
    run_id = next(item["runId"] for item in h.traces() if item["kind"] == "launch")
    for index in range(8):
        assert text.count(f"E2E reply {index} for {run_id}") == 1


@pytest.mark.integration
def test_cancel_followup_restart_and_deleted_thread_stop(real_daemon):
    h = real_daemon
    hold = h.root / "hold"
    hold.touch()
    _, session_id = h.start_task()
    eventually(lambda: any(item["kind"] == "launch" for item in h.traces()))
    h.post(f"/threads/{session_id}/cancellations", {"reason": "E2E stop"}, 202)
    h.settled(session_id, 1, "cancelled")
    hold.unlink()
    h.follow_up(session_id)
    h.settled(session_id, 2)
    h.stop_daemon()
    h.start_daemon()
    h.wait_for_daemon()
    h.follow_up(session_id)
    h.settled(session_id, 3)
    h.stop_daemon()
    launch = [item for item in h.traces() if item["kind"] == "launch"][-1]
    record = h.ctx.daemon_store.get_command(launch["commandId"])
    # A delayed Stop may outlive the user's thread deletion. Keep the original
    # command (the separate orphan tests cover retention pruning it).
    response = h.client.delete(f"/api/v1/threads/{session_id}")
    assert response.status_code == 204, response.text
    cancel = {"id": str(uuid4()), "type": "run.cancel", "commandId": launch["commandId"],
        "sessionId": session_id, "runId": launch["runId"], "agent": "codex", "reason": "Delayed E2E stop",
        "targetLeaseId": record["leaseId"]}
    h.ctx.daemon_store.enqueue_command(h.node_id, cancel)
    h.start_daemon()
    eventually(lambda: h.ctx.daemon_store.get_command(cancel["id"])["status"] == "completed")
    eventually(lambda: not list((h.root / "state").rglob("terminal-events/*.json")))
    assert not list((h.root / "state").rglob("*.rejected"))
    assert len([item for item in h.traces() if item["kind"] == "launch"]) == 3


@pytest.mark.integration
def test_restart_replays_retained_terminal_without_executing_again(real_daemon):
    h = real_daemon
    h.fault("offline-terminal")
    task_id, session_id = h.start_task()
    eventually(lambda: any(item["kind"] == "offline-terminal" for item in h.traces()))
    h.stop_daemon()
    assert list((h.root / "state").rglob("terminal-events/*.json"))
    h.fault("none")
    h.start_daemon()
    h.settled(session_id, 1)
    assert h.client.get(f"/api/v1/tasks/{task_id}").json()["status"] == "done"
    h.follow_up(session_id)
    h.settled(session_id, 2)


@pytest.mark.integration
def test_permanent_rejection_survives_restart_until_audited_retry(real_daemon, monkeypatch):
    h = real_daemon
    original = h.ctx.registry.handle_durable_report

    def refuse_terminal(node_id, event, *args):
        if event["type"] == "run.completed":
            raise CommandEventMismatchError("E2E deliberate permanent refusal")
        return original(node_id, event, *args)

    monkeypatch.setattr(h.ctx.registry, "handle_durable_report", refuse_terminal)
    task_id, session_id = h.start_task()
    rejected = eventually(lambda: list((h.root / "state").rglob("*.rejected")))[0]
    h.stop_daemon()
    saved = rejected.read_text()
    assert json.loads(saved)["status"] == 409
    assert "E2E deliberate permanent refusal" in saved
    monkeypatch.setattr(h.ctx.registry, "handle_durable_report", original)
    h.start_daemon()
    h.wait_for_daemon()
    assert rejected.read_text() == saved
    assert h.session(session_id)["status"] == "running"
    h.stop_daemon()
    subprocess.run(["node", str(ROOT / "packages/relay-daemon/tests/fixtures/report-e2e.mjs"),
        str(h.root / "profile.json"), "retry", rejected.stem], cwd=ROOT, check=True, timeout=10)
    assert not rejected.exists()
    audits = list(rejected.parent.glob("*.audit"))
    assert len(audits) == 1
    assert "E2E deliberate permanent refusal" in audits[0].read_text()
    h.start_daemon()
    h.settled(session_id, 1)
    assert h.client.get(f"/api/v1/tasks/{task_id}").json()["status"] == "done"
    h.follow_up(session_id)
    h.settled(session_id, 2)
