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
