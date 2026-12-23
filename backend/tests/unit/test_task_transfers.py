from relay.persistence.session.transfers import task_transfers


def test_only_observed_task_dependencies_show_as_team_handoffs():
    items = [
        {"workItemId": key, "assignmentId": key, "dependsOnWorkItemIds": deps}
        for key, deps in [("a", []), ("b", ["a"]), ("c", []), ("d", ["c"])]
    ]
    manifest = {"roundId": "round", "workGraph": {"items": items}}
    runs = [
        {"id": key, "assignmentId": key, "logicalAgentId": key, "status": "completed"}
        for key in ("a", "b", "c")
    ]
    session = {"collaborationRounds": [manifest], "agentRuns": runs, "status": "running"}
    assert task_transfers(session) == {}
    manifest["workScope"] = {"kind": "task", "taskId": "task"}
    [item] = task_transfers(session)["taskTransfers"]
    assert (item["from"], item["to"], item["kind"]) == ("a", "b", "handoff")
    assert item["stage"] == "completed"


def test_cancelled_delegation_without_a_receiver_is_not_queued():
    manifest = {
        "roundId": "round", "workScope": {"kind": "task", "taskId": "task"},
        "delegation": {
            "requestedByAgentId": "a", "targetAgentId": "b",
            "childAssignmentId": "child", "resumeAssignmentId": "resume",
        },
    }
    [item] = task_transfers({"status": "cancelled", "collaborationRounds": [manifest]})["taskTransfers"]
    assert item["stage"] == "cancelled"


def test_consultation_transfer_carries_question_id_and_tracks_return():
    manifest = {
        "roundId": "round", "workScope": {"kind": "task", "taskId": "task"},
        "consultation": {
            "questionId": "q_123",
            "requestedByAgentId": "a",
            "targetAgentId": "b",
            "requesterWorkItemId": "w_a",
            "childAssignmentId": "child",
            "resumeAssignmentId": "resume",
            "question": "Which contract applies?",
        },
    }
    open_session = {
        "status": "running",
        "collaborationRounds": [manifest],
        "agentRuns": [{"id": "run_b", "assignmentId": "child", "status": "running"}],
    }
    [open_item] = task_transfers(open_session)["taskTransfers"]
    assert open_item["answerStatus"] == "open"
    assert "answer" not in open_item

    answered_session = {
        "status": "running",
        "collaborationRounds": [manifest],
        "agentRuns": [
            {
                "id": "run_b",
                "assignmentId": "child",
                "status": "completed",
                "workResult": {
                    "status": "done",
                    "note": "400",
                    "evidence": ["ok"],
                    "messages": [{"kind": "answer", "toWorkItemId": "w_a", "inReplyTo": "q_123", "text": "Return 400."}],
                },
            },
        ],
    }
    [answered_item] = task_transfers(answered_session)["taskTransfers"]
    assert answered_item["kind"] == "consult"
    assert answered_item["questionId"] == "q_123"
    assert answered_item["description"] == "Which contract applies?"
    assert answered_item["stage"] == "returned"
    assert answered_item["answerStatus"] == "answered"
    assert answered_item["answer"] == "Return 400."

    missing_session = {
        "status": "running",
        "collaborationRounds": [manifest],
        "agentRuns": [
            {
                "id": "run_b",
                "assignmentId": "child",
                "status": "completed",
                "workResult": {
                    "status": "done",
                    "note": "Wrong reply",
                    "evidence": ["ok"],
                    "messages": [{"kind": "answer", "toWorkItemId": "w_a", "inReplyTo": "q_other", "text": "Stale"}],
                },
            },
        ],
    }
    [missing_item] = task_transfers(missing_session)["taskTransfers"]
    assert missing_item["answerStatus"] == "missing_answer"
    assert "answer" not in missing_item

    failed_session = {
        "status": "running",
        "collaborationRounds": [manifest],
        "agentRuns": [{"id": "run_b", "assignmentId": "child", "status": "failed"}],
    }
    [failed_item] = task_transfers(failed_session)["taskTransfers"]
    assert failed_item["answerStatus"] == "failed"

    cancelled_session = {
        "status": "cancelled",
        "collaborationRounds": [manifest],
        "agentRuns": [],
    }
    [cancelled_item] = task_transfers(cancelled_session)["taskTransfers"]
    assert cancelled_item["answerStatus"] == "cancelled"
