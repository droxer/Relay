"""Messages shared by private Feishu and Telegram conversations."""

import re
from typing import Any

from ..core.permission_requests import PERMISSION_TEXT_MAX_CHARS
from .formatting import Message


def clip(text: str, limit: int, suffix: str) -> str:
    """Budget in UTF-16 units so emoji never push commands past the cutoff."""
    encoded = text.encode("utf-16-le")
    if len(encoded) <= limit * 2:
        return text
    end = limit * 2 - len(suffix.encode("utf-16-le"))
    return encoded[:end].decode("utf-16-le", errors="ignore") + suffix


def reply_parts(message: Message, provider: str) -> list[Message]:
    """Keep short answers intact and cap notifications for long answers."""
    text = message.text
    limit = 4096 if provider == "telegram" else 5000
    if len(text.encode("utf-16-le")) <= limit * 2:
        return [message]
    parts = []
    for _ in range(2):
        chunk = clip(text, limit - 10, "")
        if chunk == text:
            break
        boundary = chunk.rfind("\n", len(chunk) // 2)
        end = boundary + 1 if boundary >= 0 else len(chunk)
        parts.append(text[:end])
        text = text[end:]
    suffix = "…\nRead the full answer in Relay."
    last = clip(text, limit - 10, suffix)
    shortened = last != text
    parts.append(last.removesuffix(suffix) if shortened else last)
    result = []
    start = 0
    for i, part in enumerate(parts, 1):
        prefix = f"({i}/{len(parts)})\n"
        tail = suffix if shortened and i == len(parts) else ""
        result.append(message.part(start, start + len(part), prefix, tail))
        start += len(part)
    return result


def bot_menu(projects: list[dict[str, Any]]) -> Message:
    if not projects:
        return Message("No Project Bot is available here. Connect this channel in your Project Bot settings in Relay.")
    example = projects[0]["botName"]
    intro = "Send a message directly or try" if len(projects) == 1 else "Choose a bot by name. Try"
    menu = Message(intro + "\n")
    menu.add(f"@{example} What needs my attention?", "code")
    menu.add("\n\n")
    menu.add("Available bots", "bold")
    for project in projects:
        menu.add("\n")
        menu.add("@" + project["botName"], "bold")
        menu.add(" · " + " ".join(project["name"].splitlines()))
    return menu


def permission_message(project: dict[str, Any], prompt: dict[str, Any], error: str = "") -> Message:
    target = f"{project['botAgentId']} {prompt['id']}"
    bot = f"@{project['botName']}"
    questions = prompt.get("questions")
    if questions:
        title = f"{bot} needs your input"
        lines = []
        for number, question in enumerate(questions, 1):
            hint = " (one or more)" if question.get("multiSelect") and question["options"] else ""
            lines.append(f"{number}. {question['text']}{hint}")
            for index, option in enumerate(question["options"], 1):
                description = f" — {option['description']}" if option.get("description") else ""
                lines.append(f"   {index}) {option['label']}{description}")
        detail = "\n".join(lines)
        action = f"Copy this line and add one answer per question on new lines.\n/answer {target}"
        if any(q["options"] for q in questions):
            multi = " Separate multiple choices with commas." if any(q.get("multiSelect") for q in questions) else ""
            mixed = ""
            if not all(q["options"] for q in questions):
                mixed = " Write your own answer where no options are listed."
            action += f"\n\nOr add option numbers, one line per question.{multi}{mixed}\n/pick {target}"
    else:
        tool = " ".join(prompt["toolName"].splitlines())
        title = f"{bot} requests permission to use {tool}"
        detail = prompt["input"] or "No input provided."
        action = f"To allow once, copy this line after reviewing the preview.\n/allow {target}"
    # Only Relay's own commands may occupy an unquoted line.
    preview = "\n".join(f"> {line}" for line in detail.splitlines())
    footer = f"\n\n{action}\n\nDeny this request\n/deny {target}"
    header = (error + "\n\n" if error else "") + title + "\n"
    budget = 4096 - len((header + footer).encode("utf-16-le")) // 2
    message = Message()
    message.add(header.rstrip(), "bold")
    message.add("\n")
    message.add(clip(preview, budget, "…\nPreview shortened. Review the full request in Relay first."), "pre")
    for line in footer.splitlines(keepends=True):
        if line.startswith("/"):
            message.add(line.rstrip(), "command")
            if line.endswith("\n"):
                message.add("\n")
        else:
            message.add(line)
    return message


def parse_answers(questions: list[dict[str, Any]], response: str, *, numbered: bool) -> dict[str, list[str]]:
    if numbered and not any(q["options"] for q in questions):
        raise ValueError("Use /answer for questions without numbered options.")
    lines = response.splitlines()
    if len(lines) != len(questions) or any(not line.strip() for line in lines):
        if len(questions) == 1:
            raise ValueError("Add one answer on the line below the command.")
        raise ValueError(f"Add {len(questions)} answers in order, one per line.")
    answers = {}
    for number, (question, line) in enumerate(zip(questions, lines, strict=True), 1):
        if not numbered or not question["options"]:
            if len(line.strip()) > PERMISSION_TEXT_MAX_CHARS:
                raise ValueError(f"Keep answer {number} to {PERMISSION_TEXT_MAX_CHARS} characters or fewer.")
            answers[question["id"]] = [line.strip()]
            continue
        options = question["options"]
        picks = re.split(r"[,，]", line)
        if len(picks) > 1 and not question.get("multiSelect"):
            raise ValueError(f"Choose just one option for question {number}.")
        labels = []
        for pick in picks:
            if not re.fullmatch(r"[1-9]", pick.strip()) or int(pick) > len(options):
                raise ValueError(f"Question {number} needs an option number from 1 to {len(options)}.")
            label = options[int(pick) - 1]["label"]
            if label in labels:
                raise ValueError(f"Choose each option only once for question {number}.")
            labels.append(label)
        answers[question["id"]] = labels
    return answers
