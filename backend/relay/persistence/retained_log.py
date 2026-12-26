"""Keep assistant text in the runtime format that transcript readers expect."""

from __future__ import annotations

import json
from typing import Any


def retained_log(log: str) -> str | None:
    """Skip ambiguous mixed logs instead of deleting unrecognized replies."""
    header, separator, stdout = log.partition("\nstdout:\n")
    if separator and header.startswith("[") and " Exit " in header.splitlines()[0]:
        body = _retain_stdout(stdout)
        if body is None:
            return None
        return header.splitlines()[0] + separator + body if body else ""
    return _retain_stdout(log)


def _retain_stdout(log: str) -> str | None:
    if "{" not in log:
        if any(line.startswith("● ") for line in log.splitlines()):
            return "\n".join(line for line in log.splitlines() if not line.startswith(("○ ", "⏺ ")))
        return log
    replies = []
    activity = False
    for line in log.splitlines():
        if not line.strip() or line == "[... output omitted ...]":
            continue
        try:
            event = json.loads(line)
        except ValueError, RecursionError:
            return None
        if not isinstance(event, dict):
            return None
        if event.get("type") == "stream_event":
            stream = event.get("event")
            delta = stream.get("delta") if isinstance(stream, dict) else None
            if not isinstance(stream, dict):
                return None
            index = stream.get("index")
            block = stream.get("content_block")
            if isinstance(delta, dict) and delta.get("type") == "text_delta":
                value = delta.get("text")
            elif isinstance(block, dict) and block.get("type") == "text":
                value = block.get("text")
            elif stream.get("type") == "content_block_stop":
                replies.append(json.dumps({"type": "stream_event", "event": {"type": "content_block_stop", "index": index}}))
                continue
            else:
                activity = True
                continue
            if isinstance(value, str) and value:
                frame = {"type": "content_block_delta", "index": index, "delta": {"type": "text_delta", "text": value}}
                replies.append(json.dumps({"type": "stream_event", "event": frame}))
            continue
        reply = _reply(event)
        if reply:
            replies.append(json.dumps(reply, ensure_ascii=False))
        elif _activity(event):
            activity = True
        elif event.get("type") in ("turn_start", "message_start"):
            replies.append(json.dumps({"type": event["type"]}))
        elif event.get("type") not in (
            "thread.started", "turn.started", "turn.completed", "step_start", "step_finish",
            "turn_end", "agent_start", "agent_end", "system", "init", "session",
        ):
            return None
    if replies or activity:
        return "\n".join(replies)
    return None


def _activity(event: dict[str, Any]) -> bool:
    kind = event.get("type")
    if kind in ("message_start", "message_update", "message_end"):
        msg = event.get("message")
        if isinstance(msg, dict) and (msg.get("role") == "user" or msg.get("content") == []):
            return True
    if kind == "message_update":
        update = event.get("assistantMessageEvent")
        if isinstance(update, dict) and str(update.get("type")).startswith(("thinking_", "toolcall_")):
            return True
    if kind in (
        "tool_use", "tool_call", "function_call",
        "tool_result", "tool_output", "function_call_output",
        "reasoning",
        "thinking",
        "tool_execution_start",
        "tool_execution_update",
        "tool_execution_end",
    ):
        return True
    item = event.get("item")
    if kind in ("item.started", "item.completed", "item.updated", "item.delta") and isinstance(item, dict):
        name = item.get("type")
        return isinstance(name, str) and (
            name.endswith("tool_call") or name in ("command_execution", "reasoning", "web_search", "file_change")
        )
    message = event.get("message")
    if not isinstance(message, dict):
        return False
    blocks = message.get("content")
    return message.get("role") == "toolResult" or (
        isinstance(blocks, list)
        and bool(blocks)
        and all(
            isinstance(block, dict)
            and block.get("type") in ("tool_use", "tool_result", "toolCall", "thinking", "redacted_thinking")
            for block in blocks
        )
    )


def _reply(event: dict[str, Any]) -> dict[str, Any] | None:
    kind = event.get("type")
    start = event.get("message")
    if kind == "message_start" and isinstance(start, dict) and start.get("content") == [] and start.get("role") == "assistant":
        return {"type": kind, "message": {"role": "assistant", "content": []}}
    if kind == "message_update":
        update = event.get("assistantMessageEvent")
        if isinstance(update, dict) and update.get("type") in ("text_start", "text_delta", "text_end"):
            return {
                "type": kind,
                "assistantMessageEvent": {
                    k: update[k] for k in ("type", "contentIndex", "delta", "content") if k in update
                },
            }
    if kind == "result" and isinstance(event.get("result"), str):
        return {"type": kind, "result": event["result"], "is_error": bool(event.get("is_error"))}
    if kind == "text":
        part = event.get("part")
        if isinstance(part, dict) and isinstance(part.get("text"), str):
            return {
                "type": kind,
                "delta": event.get("delta") is True,
                "part": {k: part[k] for k in ("id", "messageID", "text") if k in part},
            }
    if kind in ("item.completed", "item.delta", "item.started"):
        item = event.get("item")
        if isinstance(item, dict) and item.get("type") == "agent_message":
            if "content" in item and "text" not in item:
                content = item["content"]
                if not isinstance(content, list):
                    return None
                parts = [v["text"] for v in content if isinstance(v, dict)
                         and v.get("type") in ("text", "output_text") and isinstance(v.get("text"), str)]
                if not parts:
                    return None
                item = {**item, "text": "\n".join(parts)}
            return {"type": kind, "item": {k: item[k] for k in ("type", "id", "text", "phase", "delta") if k in item}}
    if kind == "agent_message" and isinstance(event.get("text"), str):
        return {"type": kind, "text": event["text"]}
    if kind in (
        "assistant",
        "message_end",
        "turn_end",
        "message_start",
        "message_update",
        "message",
        "assistant_message",
    ):
        message = event.get("message")
        if kind in ("message", "assistant_message") and message is None:
            message = event
        if not isinstance(message, dict) or message.get("role", "assistant") != "assistant":
            return None
        content = message.get("content", message.get("text"))
        if isinstance(content, list):
            content = [
                {"type": "text", "text": block["text"]}
                for block in content
                if isinstance(block, dict)
                and block.get("type") in ("text", "output_text")
                and isinstance(block.get("text"), str)
            ]
        if isinstance(content, (str, list)) and content:
            return {"type": kind, "message": {"role": "assistant", "content": content}}
    return None
