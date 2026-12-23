"""Encode a long Thread's legacy JSON response as its history is read."""

from __future__ import annotations

from contextlib import nullcontext
from gzip import GzipFile
from io import BytesIO
from typing import Any

from fastapi import HTTPException, Request, Response
from pydantic_core import to_json

from ...persistence.session.protocol import SessionStore


# Small reads keep the regular JSON response and compression path.
FULL_SNAPSHOT_EVENT_THRESHOLD = 32


def full_thread_response(request: Request, store: SessionStore, snapshot: dict[str, Any]) -> Response:
    compress = "gzip" in request.headers.get("accept-encoding", "")
    headers = {"Content-Encoding": "gzip", "Vary": "Accept-Encoding"} if compress else None
    with BytesIO() as output:
        stream = GzipFile(fileobj=output, mode="wb", mtime=0) if compress else nullcontext(output)
        with stream as body:
            body.write(b'{"events":[')
            first = True

            def write_event(event: dict[str, Any] | str) -> int:
                nonlocal first
                encoded = event.encode() if isinstance(event, str) else to_json(event, inf_nan_mode="null")
                if not first:
                    body.write(b",")
                body.write(encoded)
                first = False
                return len(encoded)

            count, logs = store.scan_session_history(
                snapshot["id"], before=snapshot["eventCount"], emit=write_event,
            )
            if not count:
                # A concurrent deletion can remove the events after the header read.
                try:
                    store.session_version(snapshot["id"])
                except KeyError:
                    raise HTTPException(404, "Session not found.") from None
            body.write(b'],"agentRuns":[')
            for index, run in enumerate(snapshot.pop("agentRuns", [])):
                if index:
                    body.write(b",")
                run_id = run["id"]
                body.write(to_json({**run, "agentLog": logs[run_id]} if run_id in logs else run, inf_nan_mode="null"))
            snapshot["eventCount"] = count
            snapshot.pop("events", None)
            body.write(b"],")
            body.write(to_json(snapshot, inf_nan_mode="null")[1:])

        # At this point the cursor and transaction are closed. Sending the
        # response to a slow client does not keep a database connection busy.
        return Response(output.getvalue(), media_type="application/json", headers=headers)
