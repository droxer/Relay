"""Compact snapshots for browser transcript hydration and reconciliation."""

from __future__ import annotations

import re
from hashlib import sha256
from typing import Any

from fastapi import HTTPException, Request, Response
from starlette.responses import JSONResponse

from ..conditional_get import etag_matches, request_validator, weak_etag
from ...persistence.session.protocol import SessionStore

_WINDOW_LIMIT = 160
_WINDOW_BYTES = 384 * 1024
_COMPACT_WINDOW_BYTES = 128 * 1024
_KNOWN_ARTIFACTS = re.compile(r"([0-9]{1,10}):([0-9a-f]{64})")
_KNOWN_EVENTS = re.compile(r"([0-9]{1,10}):([0-9]{1,10}):([0-9a-f]{64})")


def read_transcript_page(
    store: SessionStore, header: dict[str, Any], before: str | None, *, compact: bool = False,
) -> dict[str, Any]:
    end = int(header["eventCount"])
    if before is not None:
        if not re.fullmatch(r"[0-9]{1,10}", before) or not 0 < int(before) <= end:
            raise HTTPException(400, "Invalid transcript page boundary.")
        end = int(before)
    start, events = store.read_transcript_page(
        header["id"], before=end, limit=_WINDOW_LIMIT,
        max_bytes=_COMPACT_WINDOW_BYTES if compact and before is None else _WINDOW_BYTES,
    )
    return {"eventStart": start, "eventCount": end, "events": events}


def workflow_transcript(store: SessionStore, snapshot: dict[str, Any]) -> dict[str, Any]:
    """Return a bounded response for a Workflow mutation's current snapshot."""
    page = read_transcript_page(store, snapshot, None, compact=True)
    if page["eventStart"] == 0:
        # A complete response uses the same shape as the Thread record.
        page.pop("eventStart")
    return {**transcript_projection({**snapshot, **page}, compact=True), **page}


def _collection_revision(items: list[dict[str, Any]]) -> str:
    return sha256(JSONResponse(items).body).hexdigest()


def transcript_projection(session: dict[str, Any], *, compact: bool = False) -> dict[str, Any]:
    snapshot = {key: value for key, value in session.items() if key != "events"}
    if compact:
        # Run briefs are execution inputs. The transcript renders the events
        # and uses these run and assignment records for identity and status.
        snapshot["agentRuns"] = [
            {key: value for key, value in run.items() if key not in {"agentLog", "brief", "workspaceIdentity"}}
            for run in session.get("agentRuns", [])
        ]
        snapshot["collaborationRounds"] = [
            {**round_, "assignments": [
                {key: value for key, value in assignment.items() if key != "brief"}
                for assignment in round_.get("assignments", [])
            ]}
            for round_ in session.get("collaborationRounds", [])
        ]
    return snapshot


def _omit_derived_ids(snapshot: dict[str, Any], artifacts: list[dict[str, Any]]) -> None:
    """Only elide lists exactly reproducible from the verified projection."""
    grouped: dict[str, list[str]] = {}
    for item in artifacts:
        if run_id := item.get("agentRunId"):
            grouped.setdefault(run_id, []).append(item["id"])
    for run in snapshot["agentRuns"]:
        if run.get("artifactIds") and run["artifactIds"] == grouped.get(run["id"]):
            del run["artifactIds"]
            snapshot["deriveArtifactIds"] = True


def compact_mutation_snapshot(
    store: SessionStore, session: dict[str, Any], request: Request,
) -> dict[str, Any]:
    if "eventCount" not in session:
        session = {**session, "eventCount": len(session["events"])}
    tail = read_transcript_page(store, session, None, compact=True)
    # Mutation responses merge into the live view. Older transcript pages
    # remain reachable by sequence.
    snapshot = transcript_projection(session, compact=True)
    known = request.query_params.get("relayArtifacts")
    artifacts = snapshot.get("artifacts")
    if artifacts and known and known == _collection_revision(artifacts):
        _omit_derived_ids(snapshot, artifacts)
        snapshot.pop("artifacts")
        snapshot["unchangedArtifacts"] = known
    return {**snapshot, **tail}


def transcript_response(request: Request, session: dict[str, Any], *, compact: bool = False) -> Response:
    events = session["events"]
    start = session["eventStart"]
    revision = _collection_revision(events)
    snapshot = {**transcript_projection(session, compact=compact), "eventsRevision": revision}
    # Artifacts can dwarf the recent event window. Validate the complete
    # collection independently, then send only a verified append-only suffix.
    artifacts = snapshot.pop("artifacts") if compact and snapshot.get("artifacts") else None
    if artifacts:
        snapshot["artifactsRevision"] = _collection_revision(artifacts)
    etag = weak_etag(bytes(JSONResponse(snapshot).body))
    headers = {"ETag": etag.decode("ascii"), "Cache-Control": "no-store"}
    if etag_matches(request_validator(request), etag):
        return Response(status_code=304, headers=headers)

    if artifacts:
        artifact_offset = 0
        prefix = _KNOWN_ARTIFACTS.fullmatch(request.query_params.get("relayArtifacts", ""))
        if prefix and 0 < (size := int(prefix[1])) <= len(artifacts):
            stamp = snapshot["artifactsRevision"] if size == len(artifacts) else _collection_revision(artifacts[:size])
            if stamp == prefix[2]:
                artifact_offset = size
                _omit_derived_ids(snapshot, artifacts)
        snapshot.update(artifactOffset=artifact_offset, artifactTotal=len(artifacts), artifacts=artifacts[artifact_offset:])
    offset = 0
    known = _KNOWN_EVENTS.fullmatch(
        request.headers.get("x-relay-thread-events") or request.query_params.get("relayEvents", "")
    )
    if known:
        known_start, count, expected_revision = int(known[1]), int(known[2]), known[3]
        if start == known_start and 0 < count <= len(events):
            prefix_revision = revision if count == len(events) else _collection_revision(events[:count])
            if prefix_revision == expected_revision:
                offset = count
    return JSONResponse({**snapshot, "eventOffset": start + offset, "events": events[offset:]}, headers=headers)
