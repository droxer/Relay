"""Transient transport dictionary. A miss always requires the original report."""
from collections import OrderedDict
from hashlib import sha256
import json
import re
from threading import Lock
from time import monotonic
from typing import Any

from fastapi import HTTPException

_LIMIT = 32 * 1024 * 1024
_REFERENCE = re.compile(rb'(?<="contentBase64":")@([0-9a-f]{64})(?=")')


def _scope(node: str, event: dict[str, Any]) -> tuple[str, ...]:
    fields = [node]
    for key in ("commandId", "leaseId", "sessionId", "runId"):
        value = event.get(key)
        if not isinstance(value, str) or not 0 < len(value) <= 128:
            raise ValueError("Invalid preview scope.")
        fields.append(value)
    return tuple(fields)


class PreviewContent:
    def __init__(self) -> None:
        self._entries: OrderedDict[tuple[str, ...], tuple[float, bytes]] = OrderedDict()
        self._size = 0
        self._lock = Lock()

    def _expire(self, now: float) -> None:
        while self._entries and (self._size > _LIMIT or next(iter(self._entries.values()))[0] <= now):
            self._size -= len(self._entries.popitem(last=False)[1][1])

    def remember(self, node: str, event: dict[str, Any]) -> bool:
        try:
            scope = _scope(node, event)
        except ValueError:
            return False
        saved = False
        for file in event["generatedFiles"]:
            text = file.get("contentBase64") if isinstance(file, dict) else None
            if not isinstance(text, str) or not 4096 <= len(text) <= 2_796_204 or not re.fullmatch(r"[A-Za-z0-9+/]+=*", text):
                continue
            data = text.encode("ascii")
            key = (*scope, sha256(data).hexdigest())
            with self._lock:
                now = monotonic()
                if old := self._entries.pop(key, None):
                    self._size -= len(old[1])
                self._entries[key] = (now + 600, data)
                self._size += len(data)
                self._expire(now)
            saved = True
        return saved

    def expand(self, node: str, raw: bytearray, limit: int) -> bytearray:
        event = json.loads(raw)
        if not isinstance(event, dict) or event.get("type") not in ("run.completed", "run.failed"):
            raise ValueError("Invalid preview reference report.")
        scope = _scope(node, event)
        # Only splice safe Base64 bytes. Preserve all other JSON bytes verbatim
        # so the ordinary durable receipt authenticates the original payload.
        result = bytearray()
        offset = 0
        for match in _REFERENCE.finditer(raw):
            with self._lock:
                self._expire(monotonic())
                item = self._entries.get((*scope, match[1].decode("ascii")))
            if not item:
                raise HTTPException(412, "Preview content unavailable.")
            if len(result) + len(raw) - offset - len(match[0]) + len(item[1]) > limit:
                raise HTTPException(413, "Expanded report exceeds JSON body limit.")
            result.extend(raw[offset:match.start()])
            result.extend(item[1])
            offset = match.end()
        if not offset:
            raise ValueError("Missing preview reference.")
        result.extend(raw[offset:])
        return result
