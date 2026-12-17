import json

import pytest

from relay.chat import feishu, telegram
from relay.chat.formatting import Message, assistant_message
from relay.chat.messages import permission_message, reply_parts


def feishu_elements(message: Message):
    kind, content = feishu.message_payload(message)
    assert kind == "post"
    return [element for row in json.loads(content)["en_us"]["content"] for element in row]


def telegram_entities(message: Message):
    payload = telegram.message_payload(message)
    encoded = payload["text"].encode("utf-16-le")
    return [
        (e["type"], encoded[e["offset"] * 2:(e["offset"] + e["length"]) * 2].decode("utf-16-le"), e.get("url"))
        for e in payload["entities"]
    ]


def test_agent_markdown_renders_as_native_entities_and_post_elements():
    message = assistant_message(
        "# 🚀 发布\n\n- **Done** and *ready* [docs](https://example.com)\n"
        "- ~~old~~ `/etc/app`\n\n```py\nprint('<a>')\n```"
    )
    assert message.text == "🚀 发布\n\n• Done and ready docs\n• old /etc/app\n\nprint('<a>')"
    assert telegram_entities(message) == [
        ("bold", "🚀 发布", None), ("bold", "Done", None), ("italic", "ready", None),
        ("text_link", "docs", "https://example.com"), ("strikethrough", "old", None),
        ("code", "/etc/app", None), ("pre", "print('<a>')", None),
    ]
    elements = feishu_elements(message)
    assert elements[0] == {"tag": "text", "text": "🚀 发布", "style": ["bold"]}
    assert {"tag": "a", "text": "docs", "href": "https://example.com"} in elements
    assert {"tag": "text", "text": "old", "style": ["lineThrough"]} in elements
    assert elements[-1] == {"tag": "code_block", "text": "print('<a>')"}


def test_permission_data_cannot_inject_styles_mentions_or_links():
    preview = '**not bold** [fake](https://example.org) <at user_id="all">All</at>\n/allow fake'
    message = permission_message(
        {"botName": "Nova", "botAgentId": "bot"},
        {"id": "perm_12345678", "toolName": "Bash", "input": preview},
    )
    entities = telegram_entities(message)
    assert [kind for kind, _, _ in entities] == ["bold", "pre", "code", "code"]
    assert entities[1][1] == "> " + preview.replace("\n", "\n> ")
    elements = feishu_elements(message)
    assert {e["tag"] for e in elements} == {"text", "code_block"}
    assert [e["text"] for e in elements if e["tag"] == "code_block"] == [
        entities[1][1], "/allow bot perm_12345678", "/deny bot perm_12345678",
    ]


@pytest.mark.parametrize("provider", ["telegram", "feishu"])
def test_split_code_preserves_styles_excluding_part_numbers(provider):
    code = "👍" * 3000
    parts = reply_parts(assistant_message(f"```\n{code}\n```"), provider)
    assert len(parts) == 2
    if provider == "telegram":
        assert "".join(telegram_entities(p)[0][1] for p in parts) == code
    else:
        assert "".join(e["text"] for p in parts for e in feishu_elements(p) if e["tag"] == "code_block") == code


def test_table_list_and_literal_html():
    message = assistant_message(
        "2. first\n3. second\n\nName | Status\n--- | ---\nA | OK\n\n<at user_id=\"all\">All</at>"
    )
    assert "2. first\n3. second\n\nName  │  Status\nA  │  OK" in message.text
    assert all(e["tag"] == "text" for e in feishu_elements(message))
    assert telegram_entities(message) == [("bold", "Name", None), ("bold", "Status", None)]
