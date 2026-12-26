from __future__ import annotations

import asyncio
import json
import time
from collections import deque
from collections.abc import AsyncIterator
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from fastapi import APIRouter, Request
from fastapi.responses import StreamingResponse
from starlette.concurrency import run_in_threadpool

from ...core.settings import StreamSettings
from ...persistence.listeners import thread_activity_key
from ...realtime.event_notifier import SharedVersionProbe, session_event_key
from ..actors import (
    get_session_header_for_actor,
    request_actor,
    request_actor_or_sandbox,
)
from ..deps import AppContext, AppContextDep

router = APIRouter()


# Session lifecycle states after which no further events are appended; the
# stream flushes the backlog and closes when it sees one of these.
TERMINAL_SESSION_STATUSES = frozenset({"completed", "failed", "cancelled"})
# Agent subprocesses emit output in small chunks, but this tail loop is the
# final hop before the browser; its knobs are validated in core/settings.py.
_STREAM_SETTINGS = StreamSettings.from_env()
_STREAM_FALLBACK_SECONDS = _STREAM_SETTINGS.fallback_seconds
_STREAM_CONNECTED_FALLBACK_SECONDS = 5.0
_STREAM_EVENT_PAGE_LIMIT = _STREAM_SETTINGS.event_page_limit
_STREAM_EVENT_PAGE_BYTES = 1024 * 1024
_STREAM_HEARTBEAT_SECONDS = 15.0
_STREAM_MAX_SECONDS = _STREAM_SETTINGS.max_seconds
# A wake is followed by this pause before the page read, so a burst of output
# batches committed in quick succession is read as one page instead of one
# read per commit.
_STREAM_COALESCE_SECONDS = 0.03


_SEQ_CURSOR_PREFIX = "seq:"


def _parse_sequence_cursor(value: str | None) -> int | None:
    """Parse a ``seq:<n>`` SSE cursor into the next sequence to read (``n + 1``)."""
    if not value or not value.startswith(_SEQ_CURSOR_PREFIX):
        return None
    raw = value[len(_SEQ_CURSOR_PREFIX) :]
    if not raw.isdigit():
        return None
    return int(raw) + 1


def _parse_after_sequence(value: str | None) -> int | None:
    if not value or not value.isdigit():
        return None
    return int(value)


def _sse_frame(
    data: dict[str, Any], *, event: str | None = None, frame_id: str | None = None
) -> bytes:
    event_id = frame_id if frame_id is not None else data.get("id")
    prefix = f"id: {event_id}\n" if isinstance(event_id, str) and event_id else ""
    prefix += f"event: {event}\n" if event else ""
    encoded = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    return f"{prefix}data: {encoded}\n\n".encode("utf-8", errors="backslashreplace")


@dataclass
class _EventTail:
    """Where one SSE connection stands in a thread's event log."""

    after_event_id: str | None
    start: float
    last_heartbeat: float
    next_sequence: int | None = None
    use_sequence_cursor: bool = False
    status: Any = None
    # Whether the last wait ended because a publish arrived. A wait that
    # timed out instead is the missed-notification fallback, which only has
    # to confirm the thread's version before it is worth reading a page.
    woken: bool = True


@dataclass(frozen=True, slots=True)
class _TailPage:
    next_sequence: int
    version: int
    status: str
    frames: deque[bytes]


def _open_event_tail(request: Request) -> _EventTail:
    # EventSource keeps the original URL across automatic reconnects but
    # advances Last-Event-ID as frames arrive. Prefer that live cursor over
    # the URL's initial `after`/`afterSequence` value so a reconnect does not
    # replay the entire stream window.
    last_event_id = request.headers.get("last-event-id")
    after_param = request.query_params.get("after")
    after_seq_param = _parse_after_sequence(request.query_params.get("afterSequence"))
    cursor_mode = request.query_params.get("cursor")
    start = time.monotonic()

    if last_event_id:
        seq_from_header = _parse_sequence_cursor(last_event_id)
        if seq_from_header is not None:
            return _EventTail(
                after_event_id=None,
                start=start,
                last_heartbeat=start,
                next_sequence=seq_from_header,
                use_sequence_cursor=True,
            )
        return _EventTail(
            after_event_id=last_event_id,
            start=start,
            last_heartbeat=start,
            use_sequence_cursor=cursor_mode == "sequence",
        )

    if after_seq_param is not None:
        return _EventTail(
            after_event_id=None,
            start=start,
            last_heartbeat=start,
            next_sequence=after_seq_param,
            use_sequence_cursor=True,
        )

    seq_from_after = _parse_sequence_cursor(after_param)
    if seq_from_after is not None:
        return _EventTail(
            after_event_id=None,
            start=start,
            last_heartbeat=start,
            next_sequence=seq_from_after,
            use_sequence_cursor=True,
        )

    return _EventTail(
        after_event_id=after_param,
        start=start,
        last_heartbeat=start,
        use_sequence_cursor=cursor_mode == "sequence",
    )


async def _read_tail_page(
    ctx: AppContext, session_id: str, tail: _EventTail
) -> _TailPage | None:
    """The next page after the tail's cursor, advancing it; None once the thread is gone."""
    def read() -> _TailPage:
        page = ctx.session_store.read_event_page(
            session_id,
            after_event_id=tail.after_event_id if tail.next_sequence is None else None,
            after_sequence=tail.next_sequence,
            limit=_STREAM_EVENT_PAGE_LIMIT,
            max_bytes=_STREAM_EVENT_PAGE_BYTES,
        )
        frames: deque[bytes] = deque()
        if page.get("cursorReset"):
            frames.append(
                _sse_frame(
                    {
                        "reason": "cursor_reset",
                        "nextSequence": 0,
                        "version": page["version"],
                    },
                    event="rewind",
                    frame_id="",
                )
            )
        events = page["events"]
        raw_sequences = page.get("sequences")
        sequences = (
            raw_sequences
            if tail.use_sequence_cursor and isinstance(raw_sequences, list) and len(raw_sequences) == len(events)
            else None
        )
        for index, event in enumerate(events):
            frame_id = f"{_SEQ_CURSOR_PREFIX}{sequences[index]}" if sequences is not None else None
            frames.append(_sse_frame(event, frame_id=frame_id))
        return _TailPage(page["nextSequence"], page["version"], page["status"], frames)

    try:
        page = await run_in_threadpool(read)
    except KeyError:
        return None
    tail.next_sequence = page.next_sequence
    tail.status = page.status
    return page


def _fallback_seconds(ctx: AppContext) -> float:
    bridge = ctx.notification_bridge
    if bridge and bridge.stats()["connected"]:
        return max(_STREAM_FALLBACK_SECONDS, _STREAM_CONNECTED_FALLBACK_SECONDS)
    return _STREAM_FALLBACK_SECONDS


async def _tail_has_news(
    ctx: AppContext, session_id: str, tail: _EventTail, probe: SharedVersionProbe, interval: float,
) -> bool | None:
    """Whether a page read is worth it; None once the thread is gone.

    After a wake it always is. After a fallback timeout, compare the thread's
    version — one primary-key read — with the cursor, and read a page only
    when events were appended that no notification announced.
    """
    if tail.woken or tail.next_sequence is None:
        return True
    version = await probe.read(
        lambda: run_in_threadpool(ctx.session_store.session_version, session_id), interval,
    )
    return None if version is None else version > tail.next_sequence


def _finished_frame(page: _TailPage) -> bytes | None:
    """The closing frame once a terminal thread's history is fully sent."""
    status = page.status
    history_drained = page.next_sequence >= page.version
    if status in TERMINAL_SESSION_STATUSES and history_drained:
        return _sse_frame({"status": status}, event="done")
    return None


def _timer_frames(tail: _EventTail, status: Any, now: float) -> tuple[list[bytes], bool]:
    """A due heartbeat, then the timeout close; True when the stream must end."""
    frames: list[bytes] = []
    if now - tail.last_heartbeat >= _STREAM_HEARTBEAT_SECONDS:
        timestamp = datetime.now(UTC).isoformat().replace("+00:00", "Z")
        frames.append(_sse_frame({"timestamp": timestamp}, event="heartbeat"))
        tail.last_heartbeat = now
    if now - tail.start >= _STREAM_MAX_SECONDS:
        frames.append(_sse_frame({"status": status, "reason": "timeout"}, event="done"))
        return frames, True
    return frames, False


def _tail_wait_seconds(tail: _EventTail, now: float, fallback_seconds: float) -> float:
    wait_seconds = min(
        fallback_seconds,
        _STREAM_HEARTBEAT_SECONDS - (now - tail.last_heartbeat),
        _STREAM_MAX_SECONDS - (now - tail.start),
    )
    return max(0.001, wait_seconds)


@router.get("/threads/activity/changes")
async def thread_activity_changes(request: Request, ctx: AppContextDep) -> StreamingResponse:
    actor = await run_in_threadpool(request_actor, request, ctx.auth_store)
    key = thread_activity_key(actor["userId"])
    notifier = ctx.control_plane_notifier

    async def updates() -> AsyncIterator[bytes]:
        deadline = time.monotonic() + _STREAM_MAX_SECONDS
        with notifier.observe(key) as version:
            yield b": connected\n\n"
            while (remaining := deadline - time.monotonic()) > 0:
                await notifier.wait(key, version, timeout=min(remaining, _STREAM_HEARTBEAT_SECONDS))
                if notifier.version(key) > version:
                    # Coalesce bursts such as a local wake and its PostgreSQL echo.
                    await asyncio.sleep(_STREAM_COALESCE_SECONDS)
                    version = notifier.version(key)
                    yield _sse_frame({}, event="changed")
                else:
                    yield b": heartbeat\n\n"

    return StreamingResponse(
        updates(), media_type="text/event-stream",
        headers={"Cache-Control": "private, no-store", "X-Accel-Buffering": "no"},
    )


@router.get("/threads/{session_id}/events")
async def session_events(
    session_id: str, request: Request, ctx: AppContextDep
) -> StreamingResponse:
    actor = await run_in_threadpool(request_actor_or_sandbox, request, ctx.auth_store, ctx.registry)
    # Authorize before the stream opens so 403/404 surface as normal responses.
    access = await run_in_threadpool(
        get_session_header_for_actor, ctx.session_store, session_id, actor, projection="access"
    )

    async def event_stream() -> AsyncIterator[bytes]:
        # Server-side tail-poll: read only newly appended rows from the event
        # log each tick. The web client coalesces that tick's message frames
        # into one render commit, while other SSE consumers keep the existing
        # one-domain-event-per-frame contract.
        tail = _open_event_tail(request)
        bounded = request.query_params.get("catchup") == "snapshot" and tail.use_sequence_cursor
        # Authorization already read the version. Skip even the first page
        # when it cannot possibly cover the backlog.
        if (bounded and tail.next_sequence is not None
                and access["eventCount"] - tail.next_sequence > _STREAM_EVENT_PAGE_LIMIT):
            yield _sse_frame({"version": access["eventCount"]}, event="snapshot")
            return
        notification_key = session_event_key(session_id)
        notifier = ctx.control_plane_notifier
        with notifier.version_probe(notification_key) as probe:
            while not await request.is_disconnected():
                with notifier.observe(notification_key) as observed_version:
                    interval = _fallback_seconds(ctx)
                    has_news = await _tail_has_news(ctx, session_id, tail, probe, interval)
                    if has_news is None:
                        return
                    read_again = False
                    if has_news:
                        page = await _read_tail_page(ctx, session_id, tail)
                        if page is None:
                            return
                        # Browser clients can rehydrate the latest window over
                        # HTTP and page older events on demand. Never advance
                        # Last-Event-ID past events the browser has not received.
                        if bounded and page.frames and (
                            page.next_sequence < page.version
                            or sum(map(len, page.frames)) > _STREAM_EVENT_PAGE_BYTES
                        ):
                            yield _sse_frame({"version": page.version}, event="snapshot")
                            return
                        sent_events = bool(page.frames)
                        while page.frames:
                            yield page.frames.popleft()
                        if sent_events:
                            tail.last_heartbeat = time.monotonic()
                            # Keep draining a backlog. Also reread the status if
                            # events arrived between the page's version and row reads.
                            read_again = page.next_sequence != page.version
                        finished = _finished_frame(page)
                        del page
                        if finished is not None:
                            yield finished
                            return
                        if sent_events:
                            # StreamingResponse holds its last yielded chunk
                            # while waiting for the next one. Drop that reference
                            # before parking the stream without writing wire bytes.
                            yield b""
                    now = time.monotonic()
                    frames, timed_out = _timer_frames(tail, tail.status, now)
                    for frame in frames:
                        yield frame
                    if timed_out:
                        return
                    if read_again:
                        tail.woken = True
                        continue
                    # The observation predates the page read and frame sends, so
                    # wait still sees a commit that raced with either operation.
                    tail.woken = await notifier.wait(
                        notification_key, observed_version, timeout=_tail_wait_seconds(tail, now, interval)
                    )
                if tail.woken:
                    await asyncio.sleep(_STREAM_COALESCE_SECONDS)

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
