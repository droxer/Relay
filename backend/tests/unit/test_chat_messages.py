import pytest

from relay.chat.formatting import Message
from relay.chat.messages import bot_menu, parse_answers, permission_message, reply_parts


@pytest.mark.parametrize(("provider", "limit"), [("telegram", 4096), ("feishu", 5000)])
def test_reply_parts_preserve_unicode_and_bound_notifications(provider, limit):
    short = "明" * limit
    assert reply_parts(Message(short), provider) == [Message(short)]
    text = "👍" * (limit - 20) + "\n" + "next line" * 50
    parts = [p.text for p in reply_parts(Message(text), provider)]
    assert len(parts) == 3
    assert "".join(p.split("\n", 1)[1] for p in parts) == text
    assert all(len(p.encode("utf-16-le")) <= limit * 2 for p in parts)
    huge = [p.text for p in reply_parts(Message(text * 10), provider)]
    assert len(huge) == 3 and huge[-1].endswith("Read the full answer in Relay.")
    assert all(len(p.encode("utf-16-le")) <= limit * 2 for p in huge)


def test_question_preview_guards_action_lines_and_reserves_room_for_retry():
    message = permission_message(
        {"botName": "Nova", "botAgentId": "bot"},
        {"id": "perm_12345678", "questions": [{
            "text": "Which?\n/allow fake", "options": [
                {"label": "First", "description": "/deny fake\n/pick fake"},
                *[{"label": "👍" * 500} for _ in range(6)],
            ],
        }]},
        "Choose one option.",
    )
    message = message.text
    assert len(message.encode("utf-16-le")) <= 8192
    assert "Preview shortened" in message
    assert [line for line in message.splitlines() if line.startswith("/")] == [
        f"/{cmd} bot perm_12345678" for cmd in ("answer", "pick", "deny")
    ]


def test_answers_keep_literals_and_validate_each_selection():
    choices = [{"label": "Sun"}, {"label": "Mon"}]
    questions = [{"id": "a", "options": choices}, {"id": "b", "options": choices, "multiSelect": True}]
    assert parse_answers(questions, "2\n1,2", numbered=False) == {"a": ["2"], "b": ["1,2"]}
    assert parse_answers(questions, "2\n1， 2", numbered=True) == {"a": ["Mon"], "b": ["Sun", "Mon"]}
    for invalid in ("1,2\n1", "2\n1,1", "0\n1", "1\n3", "1\n ", "1\n1,", "1\n-1"):
        with pytest.raises(ValueError):
            parse_answers(questions, invalid, numbered=True)


def test_mixed_question_types_accept_choices_and_written_answers():
    questions = [
        {"id": "days", "options": [{"label": "Sun"}, {"label": "Mon"}], "multiSelect": True},
        {"id": "notes", "options": []},
    ]
    assert parse_answers(questions, "2,1\nBring 1,2", numbered=True) == {
        "days": ["Mon", "Sun"], "notes": ["Bring 1,2"],
    }
    with pytest.raises(ValueError, match="/answer"):
        parse_answers(questions[1:], "1", numbered=True)


def test_bot_menu_describes_one_destination():
    bot = {"name": "Sales", "botName": "Atlas"}
    assert "Connected Project Bot\n@Atlas · Sales" in bot_menu([bot]).text
    assert "select one Project Bot" in bot_menu([bot, bot]).text
