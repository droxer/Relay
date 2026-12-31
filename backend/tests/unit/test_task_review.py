"""A review distinguishes recorded execution facts from an agent's claims."""

from copy import deepcopy

from relay.tasks.review import build_review_brief


def records():
    task = {"id": "task", "title": "Fix export", "description": "Keep CSV columns stable",
            "status": "review", "updatedAt": "now", "linkedSessionIds": ["thread"]}
    manifest = {"roundId": "round", "workScope": {"kind": "task", "taskId": "task"},
                "assignments": [{"assignmentId": "build", "agentId": "agent"}],
                "workGraph": {"items": [{"assignmentId": "build", "acceptanceCriteria": ["CSV stays compatible"]}]}}
    session = {"id": "thread", "activeRoundId": "round", "collaborationRounds": [manifest],
               "agentRuns": [{"id": "run", "assignmentId": "build", "agent": "codex", "logicalAgentId": "agent",
                              "status": "completed", "exitCode": 0, "completedAt": "then",
                              "workResult": {"status": "done", "note": "Fixed CSV escaping", "evidence": ["All tests passed"], "findings": []}}],
               "artifacts": [{"id": "file-v1", "kind": "workspace_file", "title": "export.csv", "agentRunId": "run", "createdAt": "then"}]}
    return task, session


def test_review_keeps_claims_separate_from_recorded_execution():
    task, session = records()
    before = deepcopy(session)
    brief = build_review_brief(task, session)
    assert brief["goal"] == "Fix export"
    assert brief["criteria"] == ["CSV stays compatible"]
    assert brief["reports"][0]["evidence"] == ["All tests passed"]
    assert brief["reports"][0]["exitCode"] == 0
    assert brief["reports"][0]["note"] == "Fixed CSV escaping"
    assert brief["artifacts"][0]["id"] == "file-v1"
    assert brief["verification"] == "not_recorded"
    assert session == before


def test_empty_legacy_review_is_explicit_and_cannot_invent_evidence():
    task, _ = records()
    brief = build_review_brief(task, None)
    assert brief["reports"] == []
    assert brief["artifacts"] == []
    assert brief["roundId"] is None
    assert brief["criteria"] == []
    assert brief["verification"] == "not_recorded"
    assert brief["missing"] == ["thread", "criteria", "reports", "artifacts", "verification"]


def test_review_excludes_other_rounds_and_uses_latest_repair():
    task, session = records()
    revision = build_review_brief(task, session)["revision"]
    session["agentRuns"].insert(0, {"id": "old", "assignmentId": "old-assignment", "agent": "claude", "status": "failed"})
    session["agentRuns"].insert(1, {**session["agentRuns"][-1], "id": "failed-attempt", "status": "failed"})
    session["artifacts"].append({"id": "old-file", "kind": "workspace_file", "agentRunId": "old"})
    session["collaborationRounds"].append({"roundId": "unrelated", "workScope": {"kind": "thread"}, "assignments": []})
    session["activeRoundId"] = "unrelated"
    brief = build_review_brief(task, session)
    assert brief["roundId"] == "round"
    assert [run["runId"] for run in brief["reports"]] == ["run"]
    assert [item["id"] for item in brief["artifacts"]] == ["file-v1"]
    assert brief["revision"] == revision


def test_revision_changes_with_requirements_round_evidence_or_artifact_version():
    task, session = records()
    revision = build_review_brief(task, session)["revision"]
    for mutate in (
        lambda t, s: t.update(description="New requirement"),
        lambda t, s: s["collaborationRounds"][0].update(roundId="round-2"),
        lambda t, s: s["agentRuns"][0]["workResult"].update(evidence=["Different claim"]),
        lambda t, s: s["artifacts"][0].update(id="file-v2"),
        lambda t, s: t.update(executionOwner={"requestId": "request-2", "revision": 2}),
    ):
        changed_task, changed_session = deepcopy(task), deepcopy(session)
        mutate(changed_task, changed_session)
        assert build_review_brief(changed_task, changed_session)["revision"] != revision


def test_failed_truncated_and_unresolved_work_remains_visible():
    task, session = records()
    session["agentRuns"][0].update(status="failed", exitCode=1, outputTruncated=True)
    session["agentRuns"][0]["workResult"].update(status="blocked", findings=[{"note": "Missing coverage"}])
    brief = build_review_brief(task, session)
    report = brief["reports"][0]
    assert report["status"] == "failed"
    assert report["workStatus"] == "blocked"
    assert report["findings"] == ["Missing coverage"]
    assert report["outputTruncated"] is True
    assert brief["agentReportStatus"] == "blocked"
    assert brief["acceptance"]["state"] == "pending_review"
    assert brief["unresolvedItems"][0]["kind"] == "finding"
    assert brief["unresolvedItems"][0]["text"] == "Missing coverage"


def test_review_surfaces_expected_outputs_unresolved_items_and_attributed_decisions():
    task, session = records()
    session["collaborationRounds"][0]["workGraph"]["items"][0]["expectedOutputs"] = ["Updated CSV exporter"]
    session["agentRuns"][0]["workResult"].update(
        evidence=["pytest passed"],
        findings=[{"workItemId": "build", "note": "Handle CRLF"}],
        messages=[
            {"kind": "blocker", "text": "Need fixture sample"},
            {"kind": "question", "text": "Keep legacy header?"},
            {"kind": "decision", "text": "Agent chose UTF-8 default"},
        ],
    )
    session["decisions"] = [
        {"id": "dec-1", "kind": "approve", "note": "Ship with UTF-8", "createdAt": "2026-12-01T00:00:00Z", "actorUserId": "owner-1"},
        {"id": "dec-other", "kind": "reject", "note": "From another round", "roundId": "other-round"},
    ]
    brief = build_review_brief(task, session)
    assert brief["expectedOutputs"] == ["Updated CSV exporter"]
    assert [(item["kind"], item["text"]) for item in brief["unresolvedItems"]] == [
        ("finding", "Handle CRLF"),
        ("blocker", "Need fixture sample"),
        ("question", "Keep legacy header?"),
    ]
    assert [(d["source"], d["kind"], d["text"]) for d in brief["decisions"]] == [
        ("human_decision", "approve", "Ship with UTF-8"),
        ("agent_report", "decision", "Agent chose UTF-8 default"),
    ]


def test_review_only_requests_required_artifacts_after_clean_execution():
    task, session = records()
    session["collaborationRounds"][0]["workGraph"]["items"][0]["expectedOutputs"] = ["export.csv"]
    session["agentRuns"][0]["workResult"]["evidence"] = []
    session["artifacts"] = []
    brief = build_review_brief(task, session)
    assert "evidence" in brief["missing"]
    assert brief["missingEvidence"] == [{"kind": "expected_artifacts"}]


def test_unverified_execution_does_not_require_a_second_confirmation():
    task, session = records()
    run = session["agentRuns"][0]
    del run["workResult"]
    brief = build_review_brief(task, session)
    assert brief["agentReportStatus"] == "unreported"
    assert brief["verification"] == "not_recorded"
    assert brief["canAccept"]
    assert brief["missingEvidence"] == []
    run["outputTruncated"] = True
    assert build_review_brief(task, session)["missingEvidence"][0]["kind"] == "report_evidence"


def test_review_distinguishes_retried_attempts_and_previous_rounds():
    task, session = records()
    prior_manifest = {
        "roundId": "round-0",
        "workScope": {"kind": "task", "taskId": "task"},
        "assignments": [{"assignmentId": "old-build", "agentId": "agent"}],
    }
    session["collaborationRounds"].insert(0, prior_manifest)
    session["agentRuns"].insert(0, {
        "id": "round0-run", "assignmentId": "old-build", "agent": "codex", "logicalAgentId": "agent",
        "status": "failed", "exitCode": 1, "completedAt": "2026-12-01T00:00:00Z",
        "workResult": {"status": "blocked", "note": "First round failed", "evidence": []},
    })
    session["agentRuns"].insert(1, {
        "id": "attempt-1", "assignmentId": "build", "agent": "codex", "logicalAgentId": "agent",
        "status": "failed", "exitCode": 1, "completedAt": "2026-12-01T01:00:00Z",
        "workResult": {"status": "continue", "note": "Retry needed", "evidence": ["initial check failed"], "findings": [{"note": "Old defect"}]},
    })
    session["artifacts"].append({
        "id": "old-file", "kind": "workspace_file", "title": "draft.csv", "agentRunId": "attempt-1", "createdAt": "2026-12-01T01:00:00Z",
    })
    brief = build_review_brief(task, session)
    assert brief["reports"][0]["runId"] == "run"
    assert brief["reports"][0]["attempt"] == 2
    assert brief["reports"][0]["totalAttempts"] == 2
    assert brief["reports"][0]["isLatest"] is True
    assert len(brief["supersededReports"]) == 1
    assert brief["supersededReports"][0]["runId"] == "attempt-1"
    assert brief["supersededReports"][0]["attempt"] == 1
    assert brief["supersededReports"][0]["isLatest"] is False
    assert brief["supersededReports"][0]["supersededByRunId"] == "run"
    # Unresolved items come from the latest attempt, not the superseded one.
    assert brief["unresolvedItems"] == []
    artifact_flags = {item["id"]: (item["isLatestAttempt"], item.get("attempt")) for item in brief["artifacts"]}
    assert artifact_flags == {"file-v1": (True, 2), "old-file": (False, 1)}
    assert len(brief["previousRounds"]) == 1
    assert brief["previousRounds"][0]["roundId"] == "round-0"
    assert brief["previousRounds"][0]["status"] == "blocked"


def test_review_separates_agent_completion_from_owner_acceptance():
    task, session = records()
    # Agent reports done, task is still in review -> pending_review.
    review_brief = build_review_brief(task, session)
    assert review_brief["agentReportStatus"] == "done"
    assert review_brief["acceptance"]["state"] == "pending_review"

    # Auto-completed task -> distinct auto_completed state, never mistaken for owner acceptance.
    auto_task = {**task, "status": "done", "acceptancePolicy": "automatic", "events": [
        {"type": "task.status", "status": "done", "timestamp": "2026-12-02T00:00:00Z"},
    ]}
    auto_brief = build_review_brief(auto_task, session)
    assert auto_brief["agentReportStatus"] == "done"
    assert auto_brief["acceptance"]["state"] == "auto_completed"

    # Manually accepted task -> accepted state with actor, timestamp, and review revision.
    accepted_task = {**task, "status": "done", "manuallyCompletedExecutionRevision": 0, "events": [
        {"type": "task.updated", "reviewRevision": "a" * 64, "timestamp": "2026-12-02T00:01:00Z"},
        {"type": "task.status", "status": "done", "manualCompletion": True, "actorUserId": "owner-1", "timestamp": "2026-12-02T00:01:00Z"},
    ]}
    accepted_brief = build_review_brief(accepted_task, session)
    assert accepted_brief["agentReportStatus"] == "done"
    assert accepted_brief["acceptance"] == {
        "state": "accepted",
        "policy": "automatic",
        "acceptedByUserId": "owner-1",
        "acceptedAt": "2026-12-02T00:01:00Z",
        "reviewRevision": "a" * 64,
    }


def test_workflow_rework_replaces_the_step_attempt_but_preserves_unrepeated_steps():
    task, _ = records()
    task.update(reviewWorkflowRunId="flow", requiredArtifactPaths=["output/spec.md", "output/build.csv"])
    attempts = [
        {"workflowStepId": step, "assignmentId": key, "runId": key, "status": "succeeded"}
        for step, key in [("spec", "initial"), ("build", "draft"), ("check", "revise"),
                          ("build", "final"), ("check", "pass")]
    ]
    workflow = {"workflowRunId": "flow", "attemptResults": attempts,
                "assignments": [attempts[i] for i in (0, 3, 4)]}
    thread = {
        "id": "thread", "workflowRuns": [workflow],
        "agentRuns": [{"id": row["runId"], "assignmentId": row["assignmentId"],
                       "status": "completed", "exitCode": 0} for row in attempts],
        "artifacts": [
            {"id": key, "agentRunId": key, "kind": "workspace_file", "workspaceRelativePath": path}
            for key, path in zip(("initial", "draft"), task["requiredArtifactPaths"], strict=True)
        ],
    }
    brief = build_review_brief(task, thread)
    assert brief["missingArtifactPaths"] == ["output/build.csv"] and not brief["canAccept"]
    assert {r["runId"] for r in brief["reports"]} == {"initial", "final", "pass"}
    assert {r["runId"] for r in brief["supersededReports"]} == {"draft", "revise"}
    assert {a["id"]: a["isLatestAttempt"] for a in brief["artifacts"]} == {"initial": True, "draft": False}
    thread["artifacts"].append(dict(thread["artifacts"][1], id="fresh", agentRunId="final"))
    updated = build_review_brief(task, thread)
    assert updated["canAccept"] and updated["revision"] != brief["revision"]


def test_workflow_delivery_requires_current_shared_workspace_success():
    task, thread = records()
    task.update(reviewWorkflowRunId="flow", requiredArtifactPaths=["output/result.csv"])
    thread["artifacts"][0]["workspaceRelativePath"] = "output/result.csv"
    thread.pop("collaborationRounds")
    step = {"workflowStepId": "produce", "assignmentId": "build"}
    result = {**step, "runId": "run", "status": "succeeded"}
    thread["workflowRuns"] = [{"workflowRunId": "flow", "assignments": [step], "attemptResults": [result]}]
    assert build_review_brief(task, thread)["canAccept"]
    step["workflowReadOnly"] = True
    assert not build_review_brief(task, thread)["canAccept"]
    step["workflowReadOnly"] = False
    result["status"] = "blocked"
    assert not build_review_brief(task, thread)["canAccept"]
    result["status"] = "succeeded"
    step["assignmentId"] = "replacement"
    assert not build_review_brief(task, thread)["canAccept"]
