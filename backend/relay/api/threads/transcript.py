"""Compact snapshots for browser transcript hydration and reconciliation."""

from __future__ import annotations

import re
from hashlib import sha256
from typing import Any

from fastapi import HTTPException, Request, Response
from starlette.responses import JSONResponse

from ..conditional_get import etag_matches, request_validator, weak_etag
from ...persistence.session.protocol import SessionStore

# Maximum event count and payload bytes, respectively.
HISTORY_WINDOW = (160, 384 * 1024)
BROWSER_WINDOW = (320, 256 * 1024)
_WRITE_WINDOW = (160, 128 * 1024)
_KNOWN_ARTIFACTS = re.compile(r"([0-9]{1,10}):([0-9a-f]{64})")
_KNOWN_EVENTS = re.compile(r"([0-9]{1,10}):([0-9]{1,10}):([0-9a-f]{64})")


def read_transcript_page(
    store: SessionStore, header: dict[str, Any], before: str | None, *, window: tuple[int, int],
) -> dict[str, Any]:
    end = int(header["eventCount"])
    if before is not None:
        if not re.fullmatch(r"[0-9]{1,10}", before) or not 0 < int(before) <= end:
            raise HTTPException(400, "Invalid transcript page boundary.")
        end = int(before)
    limit, max_bytes = window
    start, events = store.read_transcript_page(header["id"], before=end, limit=limit, max_bytes=max_bytes)
    return {"eventStart": start, "eventCount": end, "events": events}


def workflow_transcript(store: SessionStore, snapshot: dict[str, Any]) -> dict[str, Any]:
    """Return a bounded response for a Workflow mutation's current snapshot."""
    page = read_transcript_page(store, snapshot, None, window=_WRITE_WINDOW)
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


def _history_suffix(snapshot: dict[str, Any], known: str | None, *, advertise: bool) -> None:
    """Keep the mutable last run and round. Reuse only exact, verified older prefixes."""
    runs = snapshot["agentRuns"]
    rounds = snapshot["collaborationRounds"]
    sizes = [max(0, len(runs) - 1), max(0, len(rounds) - 1)]
    if not any(sizes):
        return

    def encode(a: int, b: int) -> bytes:
        return bytes(JSONResponse([runs[:a], rounds[:b]]).body)

    current = encode(*sizes) if advertise else None
    if current and len(current) >= 8192:
        snapshot["historyRevision"] = f"{sizes[0]}:{sizes[1]}:{sha256(current).hexdigest()}"
    match = _KNOWN_EVENTS.fullmatch(known or "")
    if not match:
        return
    a, b = int(match[1]), int(match[2])
    if a > sizes[0] or b > sizes[1] or not (a or b):
        return
    prefix = current if current and [a, b] == sizes else encode(a, b)
    if sha256(prefix).hexdigest() == match[3]:
        snapshot.update(historyOffset=[a, b], agentRuns=runs[a:], collaborationRounds=rounds[b:])


def _verified_events(events: list[dict[str, Any]], start: int, token: str, revision: str | None = None) -> int:
    known = _KNOWN_EVENTS.fullmatch(token)
    if not known or int(known[1]) != start:
        return 0
    count = int(known[2])
    if not 0 < count <= len(events):
        return 0
    actual = revision if revision and count == len(events) else _collection_revision(events[:count])
    return count if actual == known[3] else 0


def _reuse_overlap(page: dict[str, Any], token: str) -> None:
    """A sliding window can retain a verified middle even when its first event changes."""
    match = _KNOWN_EVENTS.fullmatch(token)
    if not match:
        return
    index = int(match[1]) - page["eventStart"]
    count = int(match[2])
    events = page["events"]
    if index < 0 or count <= 0 or index + count > len(events):
        return
    if _collection_revision(events[index:index + count]) == match[3]:
        page.update(eventReuse=token, events=events[:index] + events[index + count:])


def compact_mutation_snapshot(
    store: SessionStore, session: dict[str, Any], request: Request,
) -> dict[str, Any]:
    if "eventCount" not in session:
        session = {**session, "eventCount": len(session["events"])}
    tail = read_transcript_page(store, session, None, window=_WRITE_WINDOW)
    # Mutation responses merge into the live view. Older transcript pages
    # remain reachable by sequence.
    snapshot = transcript_projection(session, compact=True)
    _history_suffix(snapshot, request.query_params.get("relayHistory"), advertise=False)
    known = request.query_params.get("relayArtifacts")
    artifacts = snapshot.get("artifacts")
    if artifacts and known and known == _collection_revision(artifacts):
        _omit_derived_ids(snapshot, artifacts)
        snapshot.pop("artifacts")
        snapshot["unchangedArtifacts"] = known
    offset = _verified_events(tail["events"], tail["eventStart"], request.query_params.get("relayEvents", ""))
    if offset:
        tail["eventOffset"] = tail["eventStart"] + offset
        tail["events"] = tail["events"][offset:]
    else:
        _reuse_overlap(tail, request.query_params.get("relayTail", ""))
    return {**snapshot, **tail}


def transcript_response(request: Request, session: dict[str, Any], *, compact: bool = False) -> Response:
    events = session["events"]
    start = session["eventStart"]
    encoded_events = JSONResponse(events).body
    revision = sha256(encoded_events).hexdigest()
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

    if compact:
        _history_suffix(snapshot, request.query_params.get("relayHistory"), advertise=True)
        # One extra validator covers small shifts without fetching the old
        # window from storage. Keep the normal exact-prefix fast path.
        if len(events) > 1 and len(encoded_events) >= 8192:
            skip = max(1, len(events) // 8)
            snapshot["tailRevision"] = f"{start + skip}:{len(events) - skip}:{_collection_revision(events[skip:])}"
    if artifacts:
        artifact_offset = 0
        prefix = _KNOWN_ARTIFACTS.fullmatch(request.query_params.get("relayArtifacts", ""))
        if prefix and 0 < (size := int(prefix[1])) <= len(artifacts):
            stamp = snapshot["artifactsRevision"] if size == len(artifacts) else _collection_revision(artifacts[:size])
            if stamp == prefix[2]:
                artifact_offset = size
        # Cold detail reads can also reconstruct exact links from the full
        # artifact list. Keep non-derived IDs intact.
        _omit_derived_ids(snapshot, artifacts)
        snapshot.update(artifactOffset=artifact_offset, artifactTotal=len(artifacts), artifacts=artifacts[artifact_offset:])
    token = request.headers.get("x-relay-thread-events") or request.query_params.get("relayEvents", "")
    offset = _verified_events(events, start, token, revision)
    snapshot.update(eventOffset=start + offset, events=events[offset:])
    if compact and not offset:
        _reuse_overlap(snapshot, request.query_params.get("relayTail", ""))
    return JSONResponse(snapshot, headers=headers)
