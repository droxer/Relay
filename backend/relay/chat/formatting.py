"""Render assistant Markdown once, before splitting it into provider messages."""

from dataclasses import dataclass, field
from urllib.parse import urlsplit

from markdown_it import MarkdownIt
from markdown_it.token import Token


@dataclass(frozen=True)
class Span:
    start: int
    end: int
    styles: tuple[str, ...]
    href: str = ""


@dataclass
class Message:
    text: str = ""
    spans: list[Span] = field(default_factory=list)

    def add(self, value: str, *styles: str, href: str = "") -> None:
        start = len(self.text)
        self.text += value
        if value and (styles or href):
            self.spans.append(Span(start, len(self.text), styles, href))

    def part(self, start: int, end: int, prefix: str, suffix: str) -> "Message":
        shift = len(prefix) - start
        return Message(prefix + self.text[start:end] + suffix, [
            Span(max(s.start, start) + shift, min(s.end, end) + shift, s.styles, s.href)
            for s in self.spans if s.start < end and s.end > start
        ])


_MARKDOWN = MarkdownIt("commonmark", {"html": False}).enable(["strikethrough", "table"])
_STYLES = {"strong": "bold", "em": "italic", "s": "strikethrough"}


def _web_link(url: str) -> str:
    try:
        parsed = urlsplit(url)
        if parsed.scheme in ("https", "http") and parsed.hostname and not parsed.username:
            return url
    except ValueError:
        pass
    return ""


def _inline(message: Message, tokens: list[Token], *, bold: bool) -> None:
    styles = ["bold"] if bold else []
    href = ""
    for token in tokens:
        kind = token.type
        if kind == "link_open":
            href = _web_link(str(token.attrGet("href") or ""))
        elif kind == "link_close":
            href = ""
        elif kind == "code_inline":
            if href:
                message.add(token.content, href=href)
            else:
                message.add(token.content, "code")
        elif kind in ("softbreak", "hardbreak"):
            message.add("\n")
        elif kind in ("text", "image"):
            message.add(token.content, *dict.fromkeys(styles), href=href)
        elif kind.endswith("_open") and kind[:-5] in _STYLES:
            styles.append(_STYLES[kind[:-5]])
        elif kind.endswith("_close") and kind[:-6] in _STYLES:
            styles.pop()


def assistant_message(source: str) -> Message:
    # Only three messages can be delivered. Bound parser work on very large logs.
    truncated = len(source) > 32000
    source = source[:32000]
    message = Message()
    lists: list[int | None] = []
    marker = ""
    heading = quoted = header = False
    cell = 0
    previous_end = 0
    try:
        tokens = _MARKDOWN.parse(source)
    except RecursionError:
        return Message(source)
    for token in tokens:
        kind = token.type
        if len(message.text) > 16000:
            break
        if kind in ("bullet_list_open", "ordered_list_open"):
            lists.append(int(token.attrGet("start") or 1) if kind == "ordered_list_open" else None)
        elif kind in ("bullet_list_close", "ordered_list_close"):
            lists.pop()
        elif kind == "list_item_open":
            number = lists[-1]
            marker = "  " * (len(lists) - 1) + ("• " if number is None else f"{number}. ")
            if number is not None:
                lists[-1] = number + 1
        elif kind == "list_item_close":
            marker = ""
        elif kind.startswith("heading_"):
            heading = kind == "heading_open"
        elif kind.startswith("blockquote_"):
            quoted = kind == "blockquote_open"
        elif kind.startswith("thead_"):
            header = kind == "thead_open"
        elif kind == "tr_open":
            cell = 0
        elif kind in ("td_open", "th_open"):
            cell += 1
        elif kind == "tr_close":
            cell = 0
        elif kind in ("inline", "fence", "code_block", "hr"):
            start, end = token.map or (previous_end, previous_end)
            if cell > 1:
                message.add("  │  ")
            elif message.text:
                message.add("\n\n" if start > previous_end and not (cell and not header) else "\n")
            previous_end = end
            if quoted:
                message.add("▎ ")
            message.add(marker)
            marker = ""
            if kind == "inline":
                _inline(message, token.children or [], bold=heading or header)
            elif kind == "hr":
                message.add("────────")
            else:
                message.add(token.content.removesuffix("\n"), "pre")
    if truncated and len(message.text) < 15000:
        message.add("\n… Read the full answer in Relay.")
    return message if message.text.strip() else Message(source)
