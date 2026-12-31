"""Explicit Task deliverables and evidence gaps for the current review."""

from typing import Any

from ..core.workspace_artifacts import is_thread_record_artifact, is_workspace_artifact
from ..daemon_registry.runs.artifacts import is_produced_file_path
from ..tasks.requests import TaskRequestError


def required_artifact_paths(body: dict[str, Any]) -> list[str]:
    if "requiredArtifactPaths" not in body:
        return []
    paths = body["requiredArtifactPaths"]
    if not isinstance(paths, list) or not 1 <= len(paths) <= 20:
        raise TaskRequestError(400, "task_artifact_paths_invalid")
    seen: set[str] = set()
    for path in paths:
        if (not isinstance(path, str) or len(path) > 512 or not path.isprintable() or path != path.strip()
                or "\\" in path or ":" in path or any(part in ("", ".", "..") for part in path.split("/"))
                or path in seen or is_thread_record_artifact({}, {"workspaceRelativePath": path})
                or not is_produced_file_path(path)):
            raise TaskRequestError(400, "task_artifact_paths_invalid")
        seen.add(path)
    return paths


def required_artifact_review(
    task: dict[str, Any], reports: list[dict[str, Any]], artifacts: list[dict[str, Any]],
    *, workflow: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Only credit files indexed for successful current attempts, never filenames in prose."""
    paths = task.get("requiredArtifactPaths")
    if not paths:
        return {}
    successful = {r["runId"] for r in reports if r["status"] == "completed" and r["exitCode"] == 0}
    if workflow:
        # The ledger owns attempt identity. A process can exit cleanly while
        # failing a step, or write only to a private parallel snapshot.
        current = {a["assignmentId"] for a in workflow.get("assignments", []) if not a.get("workflowReadOnly")}
        successful.intersection_update(
            result.get("runId") for result in workflow.get("attemptResults", [])
            if result.get("assignmentId") in current and result.get("status") == "succeeded"
        )
    delivered = {
        artifact.get("workspaceRelativePath") for artifact in artifacts
        if is_workspace_artifact(artifact) and artifact.get("agentRunId") in successful
    }
    return {"requiredArtifactPaths": paths, "missingArtifactPaths": [p for p in paths if p not in delivered]}


def evidence_gaps(
    reports: list[dict[str, Any]], has_session: bool, expected_outputs: list[str], artifacts: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    gaps: list[dict[str, Any]] = []
    if has_session and not reports:
        gaps.append({"kind": "no_reports"})
    for report in reports:
        # Keep the factual absence in "missing". Only gaps that need a
        # decision should prompt the owner or Project Bot to request evidence.
        clean = (
            report["status"] == "completed" and report["exitCode"] == 0
            and report["workStatus"] in (None, "done")
            and not report["outputTruncated"] and not report["findings"]
        )
        if not clean and not report["evidence"]:
            gaps.append({"kind": "report_evidence", "runId": report["runId"], "agentId": report.get("agentId")})
    if expected_outputs and not artifacts:
        gaps.append({"kind": "expected_artifacts"})
    return gaps
